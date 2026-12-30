export function keychainTemplate(): string {
  return `<header class="keychain-heading"><h1 tabindex="-1">密钥链</h1>
      <div class="keychain-heading-actions"><button type="button" class="home-button" data-terminal aria-label="返回终端" title="返回终端"></button>
      <button type="button" class="home-button primary" data-new>新建密钥</button></div></header>
      <div class="keychain-toolbar"><input type="search" aria-label="搜索密钥" placeholder="搜索名称或指纹">
      <button type="button" class="home-button" data-diagnose aria-label="一键体检密钥链" title="一键体检密钥链">一键体检</button>
      <button type="button" class="home-button" data-refresh aria-label="刷新密钥" title="刷新密钥"></button></div>
      <p class="keychain-status" role="status" hidden></p>
      <section class="keychain-diagnostics" aria-label="密钥链体检结果" hidden></section>
      <div class="keychain-list"></div>
      <dialog class="host-dialog keychain-dialog" aria-labelledby="keychain-dialog-title"><form autocomplete="off">
        <div class="dialog-heading"><h2 id="keychain-dialog-title">新建密钥</h2><button type="button" class="home-button" data-close aria-label="关闭" title="关闭"></button></div>
        <div class="host-form-grid">
          <label class="wide">名称<input name="name" maxlength="80" required></label>
          <div class="wide keychain-key-actions"><button type="button" class="home-button" data-generate title="生成 Ed25519 密钥">生成</button></div>
          <label class="wide">私钥<textarea name="privateKey" rows="6" maxlength="65536" spellcheck="false" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea></label>
          <label class="wide">私钥文件<input name="file" type="file" accept=".pem,.key,.openssh,text/plain"></label>
          <label class="wide">私钥口令<input name="passphrase" type="password" maxlength="1024" autocomplete="off"><small class="credential-help">私钥若用口令加密，请在此填写口令；未加密则留空。</small></label>
          <label class="wide">SSH 证书（可选）<textarea name="certificate" rows="3" maxlength="65536" spellcheck="false" placeholder="ssh-ed25519-cert-v01@openssh.com AAAA..."></textarea><small class="credential-help cert-expiry-hint" data-cert-expiry hidden></small><small class="credential-help">OpenSSH 用户证书（*.pub），需与私钥匹配；不使用时留空。</small></label>
          <label class="wide">公钥<textarea name="publicKey" rows="3" maxlength="16384" spellcheck="false" placeholder="ssh-ed25519 …"></textarea></label>
        </div>
        <p class="credential-help" data-key-help></p>
        <p class="host-form-error" role="alert" hidden></p>
        <div class="dialog-actions"><button type="button" class="home-button" data-close>取消</button><button class="home-button primary" type="submit">保存</button></div>
      </form></dialog>`;
}
