import {
  SSH_MSG_CHANNEL_CLOSE,
  SSH_MSG_CHANNEL_DATA,
  SSH_MSG_CHANNEL_EOF,
  SSH_MSG_CHANNEL_EXTENDED_DATA,
  SSH_MSG_CHANNEL_OPEN_CONFIRMATION,
  SSH_MSG_CHANNEL_OPEN_FAILURE,
  SSH_MSG_CHANNEL_REQUEST,
  SSH_MSG_CHANNEL_SUCCESS,
  SSH_MSG_CHANNEL_WINDOW_ADJUST,
  SSH_MSG_DEBUG,
  SSH_MSG_DISCONNECT,
  SSH_MSG_EXT_INFO,
  SSH_MSG_GLOBAL_REQUEST,
  SSH_MSG_IGNORE,
  SSH_MSG_KEXINIT,
  SSH_MSG_KEX_ECDH_REPLY,
  SSH_MSG_NEWKEYS,
  SSH_MSG_REQUEST_FAILURE,
  SSH_MSG_REQUEST_SUCCESS,
  SSH_MSG_SERVICE_ACCEPT,
  SSH_MSG_SERVICE_REQUEST,
  SSH_MSG_UNIMPLEMENTED,
  SSH_MSG_USERAUTH_FAILURE,
  SSH_MSG_USERAUTH_INFO_REQUEST,
  SSH_MSG_USERAUTH_SUCCESS,
  type SSHConnectionConfig,
  type SSHByteStream,
  type SSHPacket,
  type SessionKeys,
} from '../types';
import { isSSH2Identification, SSHTransport } from './transport';
import { SSHPacketBuilder, SSHPacketParser, nextSequenceNumber } from './packet';
import { KEXInitBuilder, filterExtInfo, isStrictKexServerMarker, negotiate, parseKEXInit, parseServerSigAlgs } from './kex';
import {
  KEX_ALGORITHM_ECDH_NISTP256,
  KEX_ALGORITHM_MLKEM768X25519_SHA256,
  getCipherSpec,
  getMacSpec,
  isCurve25519KEXAlgorithm,
} from './algorithms';
import { ECDHKeyExchange } from './kex-ecdh';
import { Curve25519KeyExchange, type Curve25519KeyPair } from './kex-curve25519';
import { MlKem768X25519KeyExchange, type MlKem768X25519KeyPair } from './kex-mlkem768x25519';
import { KeyDerivation } from './keys';
import { SSHAESCTRCipher, SSHAESGCMCipher, SSHHMAC } from './crypto';
import { SSHAuth } from './auth';
import {
  MAX_KEYBOARD_INTERACTIVE_RESPONSE_LENGTH,
  MAX_KEYBOARD_INTERACTIVE_TOTAL_RESPONSE_LENGTH,
  type KeyboardInteractiveChallenge,
} from './auth-password';
import { SSHChannel, type ChannelDataChunk } from './channel';
import { classifyHostKey } from './host-key';
import { COMPOSITE_HOST_KEY, verifyCompositeHostSignature } from './host-key-composite';
import {
  hostCertificateSignatureAlgorithm,
  isHostCertificateAlgorithmCompatible,
  isHostCertificateKeyType,
  parseHostCaKey,
  parseSSHHostCertificateBlob,
  verifyHostCertificate,
  type HostCaKey,
} from './host-certificate';
import {
  base64Bytes,
  base64UrlUnsigned,
  concat,
  encodeString,
  encodeUint32,
  readSSHBytes,
  readSSHString,
  readUint32,
  sshEcdsaSignatureToRaw,
  toBufferSource,
} from './utils';

type Cipher = SSHAESGCMCipher | SSHAESCTRCipher;

export type SSHClientPhase = 'version' | 'kex' | 'host-confirm' | 'auth' | 'authenticated' | 'closed';

// 凭据或主机信任已被拒绝时，重复连接不能解决问题，还可能触发远端账户锁定。
export class SSHAuthDefectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SSHAuthDefectError';
  }
}

export class SSHKeyExchangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SSHKeyExchangeError';
  }
}

export interface SSHHostKeyNotice {
  fingerprint: string;
  keyType: string;
  trusted: boolean;
  verifiedBy?: 'certificate';
  expectedFingerprint?: string;
}

export interface NegotiatedAlgorithms {
  kex: string | null;
  cipherC2S: string;
  cipherS2C: string;
  macC2S: string;
  macS2C: string;
}

/**
 * Session-level callbacks. The SSH client owns transport, KEX and authentication;
 * it deliberately knows nothing about WebSockets, terminals, SFTP or process channels.
 */
export interface SSHClientHost {
  status(event: string, message: string): void;
  notifyHostKey(notice: SSHHostKeyNotice): void;
  confirmHostKey(fingerprint: string, keyType: string, expectedFingerprint?: string): Promise<boolean>;
  promptKeyboardInteractive(challenge: KeyboardInteractiveChallenge): Promise<string[] | null>;
  requestAgentSignature(algorithm: string, dataToSign: Uint8Array): Promise<string>;
  authenticated(): Promise<void> | void;
  channelMessage(type: number, payload: Uint8Array): Promise<void>;
  keepaliveReply(): void;
  remoteClosed(event: string, message: string): void;
}

const MAX_VERSION_BYTES = 8192;
const MAX_DEFERRED_OUTBOUND_BYTES = 8 * 1024 * 1024;
const MAX_KEYBOARD_INTERACTIVE_ROUNDS = 16;
const KEEPALIVE_NAME = new TextEncoder().encode('keepalive@openssh.com');

/**
 * RFC 4251-4253 client transport. It handles version exchange, KEX (including strict
 * KEX, server-initiated rekey and ML-KEM hybrid KEX), host-key verification,
 * authentication and packet/channel transport. Application semantics stay in SSHSession.
 */
export class SSHClient {
  private readonly decoder = new TextDecoder();
  private readonly encoder = new TextEncoder();
  readonly transport = new SSHTransport();
  private readonly parser = new SSHPacketParser();
  private readonly config: SSHConnectionConfig;
  private readonly socket: SSHByteStream;
  private readonly host: SSHClientHost;
  phase: SSHClientPhase = 'version';
  private versionBuffer = new Uint8Array();
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  sendSequence = 0;
  private sendChain: Promise<void> = Promise.resolve();
  localKex: Uint8Array | null = null;
  remoteKex: Uint8Array | null = null;
  kexName: string | null = null;
  private hostKeyAlgorithm: string | null = null;
  ecdhPair: CryptoKeyPair | null = null;
  curvePair: Curve25519KeyPair | null = null;
  hybridPair: MlKem768X25519KeyPair | null = null;
  clientPublic: Uint8Array | null = null;
  sessionId: Uint8Array | null = null;
  private keys: SessionKeys | null = null;
  cipherC2S = 'aes128-ctr';
  cipherS2C = 'aes128-ctr';
  macC2S = 'none';
  macS2C = 'none';
  // Algorithms framing the currently active cipher objects. During a rekey the
  // negotiated values above may already describe the next keys while packets
  // must still be framed with the old transport until NEWKEYS is sent/received.
  private cipherC2SActive = this.cipherC2S;
  private cipherS2CActive = this.cipherS2C;
  private macC2SActive = this.macC2S;
  private macS2CActive = this.macS2C;
  encryptor: Cipher | null = null;
  private decryptor: Cipher | null = null;
  private signer: SSHHMAC | null = null;
  private verifier: SSHHMAC | null = null;
  private serverSigAlgs: string[] = [];
  authRequestSent = false;
  passwordAuthMethod: 'password' | 'keyboard-interactive' = 'password';
  keyboardInteractiveRounds = 0;
  private keyboardInteractivePasswordSent = false;
  private ignoreNextKexPacket = false;
  strictKex = false;
  private initialKexComplete = false;
  private firstReceivedPacketType: number | null = null;
  private receivedPacketCount = 0;
  rekeying = false;
  private kexReplyReceived = false;
  private newKeysReceived = false;
  deferOutbound = false;
  private deferredOutbound: Uint8Array[] = [];
  private deferredOutboundBytes = 0;
  private verifiedHostKeyFingerprint: string | null = null;
  private hostCaKey: HostCaKey | null = null;

  constructor(socket: SSHByteStream, config: SSHConnectionConfig, host: SSHClientHost) {
    this.socket = socket;
    this.config = config;
    this.host = host;
  }

  negotiated(): NegotiatedAlgorithms {
    return {
      kex: this.kexName,
      cipherC2S: this.cipherC2S,
      cipherS2C: this.cipherS2C,
      macC2S: this.macC2S,
      macS2C: this.macS2C,
    };
  }

  async sendVersion(): Promise<void> {
    await this.write(this.transport.getLocalIdentification());
  }

  async consume(data: Uint8Array): Promise<void> {
    if (this.phase === 'version') {
      const merged = new Uint8Array(this.versionBuffer.length + data.length);
      merged.set(this.versionBuffer);
      merged.set(data, this.versionBuffer.length);
      if (merged.length > MAX_VERSION_BYTES) throw new Error('SSH identification banner is too large');
      this.versionBuffer = merged;
      let start = 0;
      while (true) {
        const newline = this.versionBuffer.indexOf(0x0a, start);
        if (newline < 0) return;
        const bytes = this.versionBuffer.subarray(start, newline + 1);
        start = newline + 1;
        const line = this.decoder.decode(bytes).replace(/\r?\n$/, '');
        if (!line.startsWith('SSH-')) continue;
        if (!isSSH2Identification(line)) throw new Error('The server does not support SSH 2.0');
        this.transport.setRemoteVersion(line);
        const remaining = this.versionBuffer.subarray(start);
        this.versionBuffer = new Uint8Array();
        this.phase = 'kex';
        this.host.status('version_ready', 'Version exchange complete; negotiating keys');
        await this.startKex();
        if (remaining.length > 0) {
          this.parser.feed(remaining);
          await this.processPackets();
        }
        return;
      }
    }
    this.parser.feed(data);
    await this.processPackets();
  }

  private async startKex(): Promise<void> {
    this.localKex = KEXInitBuilder.build(undefined, undefined, Boolean(this.config.hostCaKey));
    await this.sendPlain(this.localKex);
  }

  private async processPackets(): Promise<void> {
    while (this.phase !== 'closed') {
      // NEWKEYS may enable inbound encryption while this same TCP chunk still
      // contains encrypted packets, so recompute framing on every iteration.
      const spec = this.decryptor ? getCipherSpec(this.cipherS2CActive) : null;
      const mac = this.decryptor ? getMacSpec(this.macS2CActive) : null;
      const packet = await this.parser.nextPacket(
        spec?.blockSize ?? 8,
        this.decryptor ? (data, sequence, aad, commit) => this.decryptor!.decrypt(data, sequence, aad, commit) : (data) => data,
        spec?.aead ? 'gcm' : mac?.etm ? 'etm' : 'standard',
        mac?.length ?? 0,
        this.verifier ? (data, mac, sequence) => this.verifier!.verify(data, sequence, mac) : undefined,
      );
      if (!packet) return;
      await this.handlePacket(packet);
    }
  }

  async handlePacket(packet: SSHPacket): Promise<void> {
    const type = packet.payload[0];
    if (this.firstReceivedPacketType === null) this.firstReceivedPacketType = type;
    this.receivedPacketCount++;
    if (this.strictKex && !this.initialKexComplete) {
      if (this.receivedPacketCount > 0xffffffff) {
        throw new SSHKeyExchangeError('Strict KEX violation: SSH sequence number wrapped during initial key exchange');
      }
      if (!this.isAllowedStrictInitialKexMessage(type)) {
        throw new SSHKeyExchangeError(`Strict KEX violation: unexpected SSH message ${type} during initial key exchange`);
      }
    }
    if (type === SSH_MSG_DISCONNECT) {
      this.validateDisconnect(packet.payload);
      this.host.remoteClosed('remote_closed', 'The SSH server closed the connection');
      return;
    }
    if (type === SSH_MSG_IGNORE) {
      const data = readSSHBytes(packet.payload, 1);
      if (data.next !== packet.payload.length) throw new Error('Malformed SSH ignore message');
      return;
    }
    if (type === SSH_MSG_DEBUG) {
      this.validateDebug(packet.payload);
      return;
    }
    if (type === SSH_MSG_UNIMPLEMENTED) {
      if (packet.payload.length !== 5) throw new Error('Malformed SSH unimplemented message');
      return;
    }
    if (type === SSH_MSG_GLOBAL_REQUEST) {
      await this.handleGlobalRequest(packet.payload);
      return;
    }
    if (type === SSH_MSG_REQUEST_SUCCESS || type === SSH_MSG_REQUEST_FAILURE) {
      this.host.keepaliveReply();
      return;
    }
    if (type === SSH_MSG_KEXINIT) {
      if (this.phase === 'kex' || this.phase === 'host-confirm') {
        await this.handleKex(type, packet.payload);
      } else if (this.rekeying) {
        throw new SSHKeyExchangeError('Duplicate SSH KEXINIT during key re-exchange');
      } else {
        await this.beginRekey(type, packet.payload);
      }
      return;
    }
    if (this.rekeying) {
      if (type === SSH_MSG_KEX_ECDH_REPLY || type === SSH_MSG_NEWKEYS || (type >= 30 && type <= 49)) {
        await this.handleKex(type, packet.payload);
        return;
      }
      // RFC 4253 section 7.1 forbids non-KEX messages after sending KEXINIT
      // until NEWKEYS. Generic transport messages were handled above.
      throw new Error(`Unexpected SSH message ${type} during key re-exchange`);
    }
    if (this.phase === 'kex' || this.phase === 'host-confirm') await this.handleKex(type, packet.payload);
    else if (this.phase === 'auth') await this.handleAuth(type, packet.payload);
    else if (this.phase === 'authenticated') await this.host.channelMessage(type, packet.payload);
  }

  private isAllowedStrictInitialKexMessage(type: number): boolean {
    if (type === SSH_MSG_KEXINIT || type === SSH_MSG_KEX_ECDH_REPLY
      || type === SSH_MSG_NEWKEYS || type === SSH_MSG_DISCONNECT) return true;
    // A wrong first_kex_packet_follows guess is discarded once; it may use any
    // KEX method message number (30-49).
    return this.ignoreNextKexPacket && type >= 30 && type <= 49;
  }

  private async beginRekey(type: number, payload: Uint8Array): Promise<void> {
    if (!this.sessionId || !this.encryptor) {
      throw new Error('Received SSH KEXINIT before the initial key exchange completed');
    }
    this.rekeying = true;
    this.deferOutbound = true;
    this.remoteKex = null;
    this.localKex = null;
    this.kexName = null;
    this.hostKeyAlgorithm = null;
    this.kexReplyReceived = false;
    this.newKeysReceived = false;
    this.ignoreNextKexPacket = false;
    this.clearEphemeralKeys();
    this.host.status('rekey_started', 'SSH key re-exchange started');
    this.localKex = KEXInitBuilder.build(undefined, undefined, Boolean(this.config.hostCaKey));
    await this.sendKexControlPacket(this.localKex);
    await this.handleKex(type, payload);
  }

  private async handleKex(type: number, payload: Uint8Array): Promise<void> {
    if (this.ignoreNextKexPacket) {
      this.ignoreNextKexPacket = false;
      return;
    }
    if (type === SSH_MSG_KEXINIT) {
      if (this.remoteKex) throw new SSHKeyExchangeError('Duplicate SSH KEXINIT');
      if (!this.localKex) throw new Error('Missing local SSH KEXINIT');
      this.remoteKex = payload;
      const client = parseKEXInit(this.localKex);
      const server = parseKEXInit(payload);
      if (!this.initialKexComplete && !this.rekeying && server.kexAlgorithms.some(isStrictKexServerMarker)) {
        if (this.firstReceivedPacketType !== SSH_MSG_KEXINIT) {
          throw new SSHKeyExchangeError('Strict KEX violation: server KEXINIT was not the first packet received');
        }
        this.strictKex = true;
      }
      this.kexName = negotiate(filterExtInfo(client.kexAlgorithms), filterExtInfo(server.kexAlgorithms), 'key exchange algorithm');
      this.hostKeyAlgorithm = negotiate(client.hostKeyAlgorithms, server.hostKeyAlgorithms, 'host key algorithm');
      this.ignoreNextKexPacket = server.firstKexPacketFollows
        && (filterExtInfo(server.kexAlgorithms)[0] !== this.kexName || server.hostKeyAlgorithms[0] !== this.hostKeyAlgorithm);
      this.cipherC2S = negotiate(client.encryptionC2S, server.encryptionC2S, 'client cipher');
      this.cipherS2C = negotiate(client.encryptionS2C, server.encryptionS2C, 'server cipher');
      // OpenSSH AEAD ciphers authenticate packets internally, independently per direction.
      this.macC2S = getCipherSpec(this.cipherC2S).aead
        ? 'none' : negotiate(client.macC2S, server.macC2S, 'client MAC');
      this.macS2C = getCipherSpec(this.cipherS2C).aead
        ? 'none' : negotiate(client.macS2C, server.macS2C, 'server MAC');
      if (negotiate(client.compressionC2S, server.compressionC2S, 'client compression') !== 'none'
        || negotiate(client.compressionS2C, server.compressionS2C, 'server compression') !== 'none') {
        throw new Error('SSH compression is not supported');
      }
      if (!this.rekeying) {
        // Initial exchange has no active cipher yet; activate immediately.
        this.cipherC2SActive = this.cipherC2S;
        this.cipherS2CActive = this.cipherS2C;
        this.macC2SActive = this.macC2S;
        this.macS2CActive = this.macS2C;
        this.host.status('kex_negotiated', this.kexName);
      }
    }
    if (type === SSH_MSG_KEXINIT || type === SSH_MSG_KEX_ECDH_REPLY) {
      if (type === SSH_MSG_KEX_ECDH_REPLY && this.kexReplyReceived) {
        throw new SSHKeyExchangeError('Duplicate SSH key exchange reply');
      }
      try {
        if (type === SSH_MSG_KEXINIT) await this.sendEcdhInit();
        else await this.handleEcdhReply(payload);
      } catch (error) {
        if (this.kexName === KEX_ALGORITHM_MLKEM768X25519_SHA256) {
          // RFC 4253 / RFC 10042: SSH_DISCONNECT_KEY_EXCHANGE_FAILED (3).
          const disconnect = concat(new Uint8Array([SSH_MSG_DISCONNECT]), encodeUint32(3),
            encodeString('SSH key exchange failed'), encodeString(''));
          try {
            await this.sendKexControlPacket(disconnect);
          } catch { /* The transport may already be closed. */ }
          // A failed negotiated hybrid exchange is terminal; never reconnect
          // repeatedly or silently renegotiate a weaker algorithm.
          if (!(error instanceof SSHAuthDefectError)) {
            throw new SSHKeyExchangeError(error instanceof Error ? error.message : 'SSH key exchange failed');
          }
        }
        throw error;
      } finally {
        if (type === SSH_MSG_KEX_ECDH_REPLY) this.clearEphemeralKeys();
      }
      if (type === SSH_MSG_KEX_ECDH_REPLY) this.kexReplyReceived = true;
      return;
    }
    if (type === SSH_MSG_NEWKEYS) {
      if (!this.kexReplyReceived || this.newKeysReceived || !this.keys || !this.encryptor) {
        throw new Error('Received NEWKEYS before completing key exchange');
      }
      this.newKeysReceived = true;
      this.cipherS2CActive = this.cipherS2C;
      this.macS2CActive = this.macS2C;
      // The server's new keys apply only to subsequent inbound packets.
      await this.enableInboundEncryption();
      if (this.strictKex) this.parser.resetSequence();
      if (this.rekeying) {
        this.rekeying = false;
        this.kexReplyReceived = false;
        this.newKeysReceived = false;
        this.clearEphemeralKeys();
        this.host.status('rekey_complete', 'SSH key re-exchange complete');
        await this.flushDeferredOutbound();
        return;
      }
      this.initialKexComplete = true;
      this.kexReplyReceived = false;
      this.newKeysReceived = false;
      this.phase = 'auth';
      this.host.status('authenticating', 'Encrypted transport established; authenticating');
      await this.sendEncrypted(new Uint8Array([SSH_MSG_SERVICE_REQUEST, ...encodeString('ssh-userauth')]));
      return;
    }
    if (this.rekeying) throw new SSHKeyExchangeError(`Unexpected SSH key exchange message ${type}`);
  }

  async sendEcdhInit(): Promise<void> {
    if (this.kexName === KEX_ALGORITHM_MLKEM768X25519_SHA256) {
      this.hybridPair = await MlKem768X25519KeyExchange.generateKeyPair();
      this.clientPublic = this.hybridPair.publicKey;
      await this.sendKexControlPacket(MlKem768X25519KeyExchange.buildInit(this.clientPublic));
      return;
    }
    if (this.kexName && isCurve25519KEXAlgorithm(this.kexName)) {
      this.curvePair = await Curve25519KeyExchange.generateKeyPair();
      this.clientPublic = await Curve25519KeyExchange.exportRawPublicKey(this.curvePair);
      await this.sendKexControlPacket(Curve25519KeyExchange.buildInit(this.clientPublic));
      return;
    }
    if (this.kexName === KEX_ALGORITHM_ECDH_NISTP256) {
      this.ecdhPair = await ECDHKeyExchange.generateKeyPair();
      this.clientPublic = await ECDHKeyExchange.exportRawPublicKey(this.ecdhPair);
      await this.sendKexControlPacket(ECDHKeyExchange.buildInit(this.clientPublic));
      return;
    }
    throw new Error(`Unsupported key exchange algorithm: ${this.kexName ?? 'none'}`);
  }

  private async handleEcdhReply(payload: Uint8Array): Promise<void> {
    if (!this.kexName || !this.clientPublic || !this.localKex || !this.remoteKex) throw new Error('Unexpected key exchange reply');
    const { hostKey, serverRawPublicKey, signature } = this.kexName === KEX_ALGORITHM_MLKEM768X25519_SHA256
      ? MlKem768X25519KeyExchange.parseReply(payload)
      : ECDHKeyExchange.parseReply(payload);
    let sharedSecret: Uint8Array;
    let hash: Uint8Array;
    if (this.kexName === KEX_ALGORITHM_MLKEM768X25519_SHA256) {
      const pair = this.hybridPair;
      this.hybridPair = null;
      if (!pair) throw new Error('Missing hybrid key exchange key');
      sharedSecret = await MlKem768X25519KeyExchange.computeSharedSecret(pair, serverRawPublicKey);
      // Same SHA-256 transcript as X25519, but with the hybrid SSH string K.
      hash = await Curve25519KeyExchange.computeExchangeHash(this.transport.getLocalVersion(), this.transport.getRemoteVersion(), this.localKex, this.remoteKex, hostKey, this.clientPublic, serverRawPublicKey, sharedSecret);
    } else if (isCurve25519KEXAlgorithm(this.kexName)) {
      if (!this.curvePair) throw new Error('Missing Curve25519 key');
      sharedSecret = await Curve25519KeyExchange.computeSharedSecret(this.curvePair.privateKey, serverRawPublicKey);
      hash = await Curve25519KeyExchange.computeExchangeHash(this.transport.getLocalVersion(), this.transport.getRemoteVersion(), this.localKex, this.remoteKex, hostKey, this.clientPublic, serverRawPublicKey, sharedSecret);
    } else {
      if (!this.ecdhPair) throw new Error('Missing ECDH key');
      sharedSecret = await ECDHKeyExchange.computeSharedSecret(this.ecdhPair.privateKey, serverRawPublicKey);
      hash = await ECDHKeyExchange.computeExchangeHash(this.transport.getLocalVersion(), this.transport.getRemoteVersion(), this.localKex, this.remoteKex, hostKey, this.clientPublic, serverRawPublicKey, sharedSecret);
    }
    const keyTypeLength = readUint32(hostKey, 0);
    if (keyTypeLength > 128 || keyTypeLength + 4 > hostKey.length) throw new Error('Malformed SSH host key');
    const keyType = this.decoder.decode(hostKey.subarray(4, 4 + keyTypeLength));
    const isCertificate = isHostCertificateKeyType(keyType);
    let signedKey = hostKey;
    let verifiedByCertificate = false;
    let expectedSignatureAlgorithm = this.hostKeyAlgorithm;
    if (isCertificate) {
      if (!this.hostKeyAlgorithm || !isHostCertificateAlgorithmCompatible(this.hostKeyAlgorithm, keyType)) {
        throw new Error(`Server used ${keyType}, but negotiated ${this.hostKeyAlgorithm ?? 'no host key algorithm'}`);
      }
      if (!this.config.hostCaKey) throw new SSHAuthDefectError('Server presented a host certificate but no host CA key is configured');
      try {
        this.hostCaKey ??= parseHostCaKey(this.config.hostCaKey);
        const certificate = parseSSHHostCertificateBlob(hostKey);
        await verifyHostCertificate({ certificate, caKey: this.hostCaKey, hostname: this.config.host });
        signedKey = certificate.publicKeyBlob;
      } catch (error) {
        throw new SSHAuthDefectError(error instanceof Error ? error.message : String(error));
      }
      expectedSignatureAlgorithm = hostCertificateSignatureAlgorithm(this.hostKeyAlgorithm);
      if (!expectedSignatureAlgorithm) throw new Error(`Unsupported host certificate algorithm: ${this.hostKeyAlgorithm}`);
      verifiedByCertificate = true;
    } else if (!this.isHostKeyAlgorithmCompatible(this.hostKeyAlgorithm, keyType)) {
      throw new Error(`Server used ${keyType}, but negotiated ${this.hostKeyAlgorithm ?? 'no host key algorithm'}`);
    }
    const fingerprint = `SHA256:${base64Bytes(new Uint8Array(await crypto.subtle.digest('SHA-256', toBufferSource(signedKey))))}`;
    if (!await this.verifyHostSignature(signedKey, signature, hash, expectedSignatureAlgorithm)) throw new SSHAuthDefectError('SSH host key signature verification failed');
    if (this.rekeying) {
      if (this.verifiedHostKeyFingerprint !== fingerprint) {
        throw new SSHKeyExchangeError('Server host key changed during SSH key re-exchange');
      }
    } else if (verifiedByCertificate) {
      const trust = classifyHostKey(this.config.expectedFingerprint, fingerprint);
      if (trust === 'trusted' || trust === 'first-seen') {
        this.host.notifyHostKey({ fingerprint, keyType, trusted: true, verifiedBy: 'certificate' });
      } else if (!await this.confirmHostKey(fingerprint, keyType, this.config.expectedFingerprint)) {
        throw new SSHAuthDefectError('Host key was not accepted');
      }
      this.host.status('host_key_verified', `Host certificate verified (${keyType})`);
      this.verifiedHostKeyFingerprint = fingerprint;
    } else {
      const trust = classifyHostKey(this.config.expectedFingerprint, fingerprint);
      if (trust === 'trusted') {
        this.host.notifyHostKey({ fingerprint, keyType, trusted: true });
      } else if (!await this.confirmHostKey(fingerprint, keyType, trust === 'changed' ? this.config.expectedFingerprint : undefined)) {
        throw new SSHAuthDefectError('Host key was not accepted');
      }
      this.host.status('host_key_verified', `Host key verified (${keyType})`);
      this.verifiedHostKeyFingerprint = fingerprint;
    }

    this.sessionId ??= hash;
    const c2s = getCipherSpec(this.cipherC2S);
    const s2c = getCipherSpec(this.cipherS2C);
    this.keys = await KeyDerivation.deriveKeys(
      sharedSecret,
      hash,
      this.sessionId,
      c2s.ivLength,
      s2c.ivLength,
      getMacSpec(this.macC2S).keyLength,
      getMacSpec(this.macS2C).keyLength,
      c2s.keyLength,
      s2c.keyLength,
    );
    // Each direction switches independently at its NEWKEYS boundary. Sending
    // ours now also works with servers that wait before sending their NEWKEYS.
    await this.sendKexControlPacket(new Uint8Array([SSH_MSG_NEWKEYS]));
    this.cipherC2SActive = this.cipherC2S;
    this.macC2SActive = this.macC2S;
    await this.enableOutboundEncryption();
  }

  clearEphemeralKeys(): void {
    this.hybridPair = null;
    this.curvePair = null;
    this.ecdhPair = null;
    this.clientPublic = null;
  }

  private async confirmHostKey(fingerprint: string, keyType: string, expectedFingerprint?: string): Promise<boolean> {
    this.phase = 'host-confirm';
    const accepted = await this.host.confirmHostKey(fingerprint, keyType, expectedFingerprint);
    if (accepted && (this.phase as SSHClientPhase) !== 'closed') this.phase = 'kex';
    return accepted;
  }

  private async verifyHostSignature(hostKey: Uint8Array, signature: Uint8Array, hash: Uint8Array, expectedAlgorithm: string | null): Promise<boolean> {
    let offset = 0;
    const keyType = readSSHString(hostKey, offset); offset = keyType.next;
    let sigOffset = 0;
    const signatureType = readSSHString(signature, sigOffset); sigOffset = signatureType.next;
    const signatureField = readSSHBytes(signature, sigOffset);
    if (signatureField.next !== signature.length) throw new Error('Malformed SSH host signature');
    const rawSignature = signatureField.value;
    if (keyType.value === COMPOSITE_HOST_KEY) {
      if (expectedAlgorithm !== COMPOSITE_HOST_KEY || signatureType.value !== COMPOSITE_HOST_KEY) {
        throw new Error('Composite host key or signature does not match the negotiated algorithm');
      }
      return verifyCompositeHostSignature(hostKey, offset, rawSignature, hash);
    }
    if (keyType.value === 'ssh-ed25519') {
      if (expectedAlgorithm !== 'ssh-ed25519' || signatureType.value !== 'ssh-ed25519') throw new Error('Ed25519 host key or signature does not match the negotiated algorithm');
      const keyField = readSSHBytes(hostKey, offset);
      if (keyField.next !== hostKey.length || keyField.value.length !== 32 || rawSignature.length !== 64) throw new Error('Malformed Ed25519 host key or signature');
      const rawKey = keyField.value;
      const key = await crypto.subtle.importKey('raw', toBufferSource(rawKey), { name: 'Ed25519' }, false, ['verify']);
      return crypto.subtle.verify('Ed25519', key, toBufferSource(rawSignature), toBufferSource(hash));
    }
    if (keyType.value.startsWith('ecdsa-sha2-nistp')) {
      if (expectedAlgorithm !== keyType.value || signatureType.value !== keyType.value) throw new Error('ECDSA host key or signature does not match the negotiated algorithm');
      const curveName = readSSHString(hostKey, offset); offset = curveName.next;
      const keyField = readSSHBytes(hostKey, offset);
      if (keyField.next !== hostKey.length) throw new Error('Malformed ECDSA host key');
      const rawKey = keyField.value;
      const curve = keyType.value.endsWith('256') ? 'P-256' : keyType.value.endsWith('384') ? 'P-384' : 'P-521';
      if (curveName.value !== keyType.value.replace('ecdsa-sha2-', '')) throw new Error('ECDSA curve name does not match the host key type');
      const digest = curve === 'P-256' ? 'SHA-256' : curve === 'P-384' ? 'SHA-384' : 'SHA-512';
      const coordinateBytes = curve === 'P-256' ? 32 : curve === 'P-384' ? 48 : 66;
      const key = await crypto.subtle.importKey('raw', toBufferSource(rawKey), { name: 'ECDSA', namedCurve: curve }, false, ['verify']);
      return crypto.subtle.verify({ name: 'ECDSA', hash: digest }, key, toBufferSource(sshEcdsaSignatureToRaw(rawSignature, coordinateBytes)), toBufferSource(hash));
    }
    if (keyType.value === 'ssh-rsa') {
      if (signatureType.value !== 'rsa-sha2-256' && signatureType.value !== 'rsa-sha2-512') throw new Error(`Unsupported RSA host signature type: ${signatureType.value}`);
      if (signatureType.value !== expectedAlgorithm) throw new Error(`RSA signature ${signatureType.value} does not match negotiated ${expectedAlgorithm}`);
      const exponent = readSSHBytes(hostKey, offset); offset = exponent.next;
      const modulusField = readSSHBytes(hostKey, offset);
      if (modulusField.next !== hostKey.length || exponent.value.length === 0 || modulusField.value.length === 0) throw new Error('Malformed RSA host key');
      const modulus = modulusField.value;
      const digest = signatureType.value === 'rsa-sha2-512' ? 'SHA-512' : 'SHA-256';
      const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', e: base64UrlUnsigned(exponent.value), n: base64UrlUnsigned(modulus), ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: digest }, false, ['verify']);
      return crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, toBufferSource(rawSignature), toBufferSource(hash));
    }
    throw new Error(`Unsupported host key type: ${keyType.value}`);
  }

  private async enableOutboundEncryption(): Promise<void> {
    if (!this.keys) throw new Error('Session keys are not available');
    const c2s = getCipherSpec(this.cipherC2SActive);
    this.encryptor = c2s.mode === 'gcm'
      ? new SSHAESGCMCipher(this.keys.encKeyClientToServer.subarray(0, c2s.keyLength), this.keys.ivClientToServer)
      : new SSHAESCTRCipher(this.keys.encKeyClientToServer.subarray(0, c2s.keyLength), this.keys.ivClientToServer);
    await this.encryptor.init();
    if (!c2s.aead) { this.signer = new SSHHMAC(this.macC2SActive, this.keys.integrityKeyC2S); await this.signer.init(); }
  }

  private async enableInboundEncryption(): Promise<void> {
    if (!this.keys) throw new Error('Session keys are not available');
    const s2c = getCipherSpec(this.cipherS2CActive);
    this.decryptor = s2c.mode === 'gcm'
      ? new SSHAESGCMCipher(this.keys.encKeyServerToClient.subarray(0, s2c.keyLength), this.keys.ivServerToClient)
      : new SSHAESCTRCipher(this.keys.encKeyServerToClient.subarray(0, s2c.keyLength), this.keys.ivServerToClient);
    await this.decryptor.init();
    if (!s2c.aead) { this.verifier = new SSHHMAC(this.macS2CActive, this.keys.integrityKeyS2C); await this.verifier.init(); }
  }

  private async handleAuth(type: number, payload: Uint8Array): Promise<void> {
    if (type === SSH_MSG_EXT_INFO) {
      if (this.authRequestSent) throw new Error('Unexpected SSH extension information after authentication started');
      this.serverSigAlgs = parseServerSigAlgs(payload);
      return;
    }
    if (type === SSH_MSG_SERVICE_ACCEPT) {
      const service = readSSHString(payload, 1);
      if (service.next !== payload.length || service.value !== 'ssh-userauth') throw new Error('Invalid SSH user authentication service acceptance');
      if (this.authRequestSent) throw new Error('Duplicate SSH user authentication service acceptance');
      const request = this.config.authMethod === 'publickey'
        ? await SSHAuth.buildPublicKeyAuthRequest(this.config.username, this.config.privateKey!, this.sessionId!, this.serverSigAlgs, this.config.keyPassphrase, this.config.certificate)
        : this.config.authMethod === 'agent'
          ? await SSHAuth.buildAgentPublicKeyAuthRequest(
            this.config.username, this.config.agentPublicKey!, this.sessionId!, this.serverSigAlgs,
            (algorithm, dataToSign) => this.host.requestAgentSignature(algorithm, dataToSign),
          )
          : SSHAuth.buildPasswordAuthRequest(this.config.username, this.config.password!);
      if (this.phase === 'closed') return;
      this.authRequestSent = true;
      // 私钥与口令一经使用即从内存清除，避免后续交互期间泄漏。
      if (this.config.authMethod === 'publickey') { this.config.privateKey = undefined; this.config.keyPassphrase = undefined; this.config.certificate = undefined; }
      else if (this.config.authMethod === 'agent') { this.config.agentPublicKey = undefined; }
      await this.sendEncrypted(request);
      return;
    }
    if (type === SSH_MSG_USERAUTH_INFO_REQUEST) {
      if (this.passwordAuthMethod !== 'keyboard-interactive' || !this.authRequestSent) {
        throw new Error('Unexpected SSH keyboard-interactive challenge');
      }
      this.keyboardInteractiveRounds++;
      if (this.keyboardInteractiveRounds > MAX_KEYBOARD_INTERACTIVE_ROUNDS) {
        throw new SSHAuthDefectError('Too many SSH keyboard-interactive challenge rounds');
      }
      const challenge = SSHAuth.parseKeyboardInteractiveChallenge(payload);
      let responses: string[];
      if (challenge.prompts.length === 0) {
        responses = [];
      } else if (!this.keyboardInteractivePasswordSent
        && this.config.password !== undefined
        && SSHAuth.isSupportedPasswordPrompt(challenge, { username: this.config.username, host: this.config.host })) {
        responses = [this.config.password];
        this.keyboardInteractivePasswordSent = true;
        this.config.password = undefined;
      } else {
        // 首次交互提示出现后，不再自动复用已保存口令，全部改为用户输入。
        this.keyboardInteractivePasswordSent = true;
        this.config.password = undefined;
        const answers = await this.host.promptKeyboardInteractive(challenge);
        if (this.phase === 'closed') return;
        if (answers === null) throw new SSHAuthDefectError('SSH keyboard-interactive authentication was cancelled or timed out');
        responses = this.validateKeyboardInteractiveAnswers(answers, challenge.prompts.length);
      }
      await this.sendEncrypted(SSHAuth.buildKeyboardInteractiveResponse(responses));
      return;
    }
    if (type === SSH_MSG_USERAUTH_SUCCESS) {
      if (payload.length !== 1) throw new Error('Malformed SSH authentication success');
      if (!this.authRequestSent) throw new Error('SSH authentication completed before credentials were sent');
      this.config.password = undefined;
      this.config.privateKey = undefined;
      this.config.certificate = undefined;
      this.config.agentPublicKey = undefined;
      this.phase = 'authenticated';
      await this.host.authenticated();
      return;
    }
    if (type === SSH_MSG_USERAUTH_FAILURE) {
      if (!this.authRequestSent) throw new Error('SSH authentication failed before credentials were sent');
      const { methods, partialSuccess } = this.validateAuthFailure(payload);
      this.config.agentPublicKey = undefined;
      if (partialSuccess) {
        if (methods.includes('keyboard-interactive')) {
          if (this.keyboardInteractiveRounds >= MAX_KEYBOARD_INTERACTIVE_ROUNDS) {
            throw new SSHAuthDefectError('Too many SSH keyboard-interactive authentication rounds');
          }
          this.keyboardInteractiveRounds++;
          this.passwordAuthMethod = 'keyboard-interactive';
          // 已通过前一因素的凭据不再保留或自动复用，后续提示必须由用户输入。
          this.config.password = undefined;
          this.keyboardInteractivePasswordSent = true;
          await this.sendEncrypted(SSHAuth.buildKeyboardInteractiveAuthRequest(this.config.username));
          return;
        }
        this.config.password = undefined;
        throw new SSHAuthDefectError('SSH authentication requires an unsupported additional factor');
      }
      if (this.config.authMethod === 'password'
        && this.passwordAuthMethod === 'password'
        && this.config.password !== undefined
        && methods.includes('keyboard-interactive')) {
        this.passwordAuthMethod = 'keyboard-interactive';
        await this.sendEncrypted(SSHAuth.buildKeyboardInteractiveAuthRequest(this.config.username));
        return;
      }
      this.config.password = undefined;
      throw new SSHAuthDefectError('SSH authentication failed');
    }
  }

  private validateKeyboardInteractiveAnswers(value: unknown, promptCount: number): string[] {
    if (!Array.isArray(value) || value.length !== promptCount) throw new Error('Invalid SSH keyboard-interactive responses');
    let total = 0;
    const answers: string[] = [];
    for (const answer of value) {
      if (typeof answer !== 'string' || answer.length > MAX_KEYBOARD_INTERACTIVE_RESPONSE_LENGTH) {
        throw new Error('Invalid SSH keyboard-interactive responses');
      }
      total += answer.length;
      if (total > MAX_KEYBOARD_INTERACTIVE_TOTAL_RESPONSE_LENGTH) throw new Error('Invalid SSH keyboard-interactive responses');
      answers.push(answer);
    }
    return answers;
  }

  private async sendPlain(payload: Uint8Array): Promise<void> {
    await this.serialSend(async () => {
      const packet = await SSHPacketBuilder.build(payload, 8, null, this.sendSequence);
      this.sendSequence = nextSequenceNumber(this.sendSequence);
      if (this.strictKex && payload[0] === SSH_MSG_NEWKEYS) this.sendSequence = 0;
      await this.write(packet);
    });
  }

  private outboundPacketMode(): 'gcm' | 'etm' | 'standard' {
    if (getCipherSpec(this.cipherC2SActive).aead) return 'gcm';
    return getMacSpec(this.macC2SActive).etm ? 'etm' : 'standard';
  }

  /** Sends a keepalive global request that expects a reply from the server. */
  async sendKeepalive(): Promise<void> {
    const name = encodeString(KEEPALIVE_NAME);
    const payload = new Uint8Array(1 + name.length + 1);
    payload[0] = SSH_MSG_GLOBAL_REQUEST;
    payload.set(name, 1);
    payload[payload.length - 1] = 1;
    await this.sendEncrypted(payload);
  }

  async sendEncrypted(payload: Uint8Array): Promise<void> {
    if (this.deferOutbound) {
      if (!this.encryptor) throw new Error('SSH encryption is not initialized');
      this.enqueueDeferredOutbound(payload.slice());
      return;
    }
    await this.serialSend(() => this.sendEncryptedRaw(payload));
  }

  async sendKexControlPacket(payload: Uint8Array): Promise<void> {
    if (!this.encryptor) {
      await this.sendPlain(payload);
      return;
    }
    await this.serialSend(() => this.sendEncryptedRaw(payload));
  }

  async sendEncryptedRaw(payload: Uint8Array): Promise<void> {
    if (!this.encryptor) throw new Error('SSH encryption is not initialized');
    const spec = getCipherSpec(this.cipherC2SActive);
    const packet = await SSHPacketBuilder.build(payload, spec.blockSize, (data, sequence, aad) => this.encryptor!.encrypt(data, sequence, aad), this.sendSequence,
      this.outboundPacketMode(),
      this.signer ? (data, sequence) => this.signer!.sign(data, sequence) : undefined);
    this.sendSequence = nextSequenceNumber(this.sendSequence);
    if (this.strictKex && payload[0] === SSH_MSG_NEWKEYS) this.sendSequence = 0;
    await this.write(packet);
  }

  private enqueueDeferredOutbound(payload: Uint8Array): void {
    if (this.deferredOutboundBytes + payload.length > MAX_DEFERRED_OUTBOUND_BYTES) {
      throw new Error('SSH deferred output limit exceeded during key re-exchange');
    }
    this.deferredOutbound.push(payload);
    this.deferredOutboundBytes += payload.length;
  }

  async flushDeferredOutbound(): Promise<void> {
    await this.serialSend(async () => {
      while (this.deferredOutbound.length > 0) {
        const payload = this.deferredOutbound.shift()!;
        this.deferredOutboundBytes -= payload.length;
        await this.sendEncryptedRaw(payload);
      }
      this.deferOutbound = false;
    });
  }

  async sendChannelData(channel: SSHChannel, chunk: ChannelDataChunk): Promise<void> {
    if (this.deferOutbound) {
      if (!this.encryptor) throw new Error('SSH encryption is not initialized');
      const payload = new Uint8Array(chunk.payloadLength);
      channel.writeChannelDataPayload(payload, 0, chunk.source, chunk.sourceOffset, chunk.bytesConsumed);
      this.enqueueDeferredOutbound(payload);
      return;
    }
    await this.serialSend(async () => {
      if (!this.encryptor) throw new Error('SSH encryption is not initialized');
      const spec = getCipherSpec(this.cipherC2SActive);
      const packet = await SSHPacketBuilder.buildWithPayloadWriter(chunk.payloadLength, (target, offset) => channel.writeChannelDataPayload(target, offset, chunk.source, chunk.sourceOffset, chunk.bytesConsumed), spec.blockSize, (data, sequence, aad) => this.encryptor!.encrypt(data, sequence, aad), this.sendSequence,
        this.outboundPacketMode(),
        this.signer ? (data, sequence) => this.signer!.sign(data, sequence) : undefined);
      this.sendSequence = nextSequenceNumber(this.sendSequence);
      await this.write(packet);
    });
  }

  /** Closes an auxiliary session channel after EOF; safe when the session is already closing. */
  async closeAuxiliaryChannel(channel: SSHChannel): Promise<void> {
    if (!channel.isOpen() || channel.hasSentClose()) return;
    try {
      await this.sendEncrypted(channel.buildEof());
      await this.sendEncrypted(channel.buildClose());
    } catch { /* The SSH session may already be closing. */ }
  }

  private async serialSend(operation: () => Promise<void>): Promise<void> {
    const next = this.sendChain.then(operation);
    this.sendChain = next.catch(() => undefined);
    await next;
  }

  async write(data: Uint8Array): Promise<void> {
    const writer = this.writer ?? this.socket.writable.getWriter();
    this.writer = writer;
    await writer.write(data);
  }

  private async handleGlobalRequest(payload: Uint8Array): Promise<void> {
    if (payload.length < 6) throw new Error('Malformed global request');
    const nameLength = readUint32(payload, 1);
    if (5 + nameLength >= payload.length) throw new Error('Malformed global request');
    try { new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(5, 5 + nameLength)); }
    catch { throw new Error('Malformed global request name'); }
    if (payload[5 + nameLength] > 1) throw new Error('Malformed global request reply flag');
    const wantsReply = payload[5 + nameLength] === 1;
    if (wantsReply && this.encryptor) await this.sendEncrypted(new Uint8Array([SSH_MSG_REQUEST_FAILURE]));
  }

  private validateDisconnect(payload: Uint8Array): void {
    if (payload.length < 13) throw new Error('Malformed SSH disconnect message');
    let offset = 5;
    offset = readSSHBytes(payload, offset).next;
    offset = readSSHBytes(payload, offset).next;
    if (offset !== payload.length) throw new Error('Malformed SSH disconnect message');
  }

  private validateDebug(payload: Uint8Array): void {
    if (payload.length < 10 || payload[1] > 1) throw new Error('Malformed SSH debug message');
    let offset = 2;
    offset = readSSHBytes(payload, offset).next;
    offset = readSSHBytes(payload, offset).next;
    if (offset !== payload.length) throw new Error('Malformed SSH debug message');
  }

  private validateAuthFailure(payload: Uint8Array): { methods: string[]; partialSuccess: boolean } {
    if (payload.length < 6) throw new Error('Malformed SSH authentication failure');
    const methodsLength = readUint32(payload, 1);
    if (methodsLength > payload.length - 6 || methodsLength + 6 !== payload.length) {
      throw new Error('Malformed SSH authentication failure');
    }
    const partialSuccess = payload[payload.length - 1];
    if (partialSuccess > 1) throw new Error('Malformed SSH authentication partial-success flag');
    let methods: string;
    try { methods = new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(5, 5 + methodsLength)); }
    catch { throw new Error('Malformed SSH authentication methods'); }
    if (methods && methods.split(',').some((method) => method.length === 0 || !/^[A-Za-z0-9@._+-]+$/.test(method))) {
      throw new Error('Malformed SSH authentication methods');
    }
    return { methods: methods ? methods.split(',') : [], partialSuccess: partialSuccess === 1 };
  }

  private isHostKeyAlgorithmCompatible(negotiated: string | null, keyType: string): boolean {
    if (!negotiated) return false;
    if (isHostCertificateAlgorithmCompatible(negotiated, keyType)) return true;
    if (negotiated === keyType) return true;
    return keyType === 'ssh-rsa' && (negotiated === 'rsa-sha2-256' || negotiated === 'rsa-sha2-512');
  }

  close(): void {
    if (this.phase === 'closed') return;
    this.phase = 'closed';
    this.clearEphemeralKeys();
    this.deferredOutbound = [];
    this.deferredOutboundBytes = 0;
    this.deferOutbound = false;
    this.rekeying = false;
    this.kexReplyReceived = false;
    this.newKeysReceived = false;
    this.strictKex = false;
    this.initialKexComplete = false;
    this.verifiedHostKeyFingerprint = null;
    this.ignoreNextKexPacket = false;
    try { this.writer?.releaseLock(); } catch { /* already released */ }
    this.writer = null;
  }
}
