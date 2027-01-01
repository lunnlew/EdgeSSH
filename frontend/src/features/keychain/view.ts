export function keychainTemplate(): string {
  return `<header class="keychain-heading"><h1 tabindex="-1"><span data-i18n-zh="密钥链" data-i18n-en="Keychain">密钥链</span></h1>
      <div class="keychain-heading-actions"><button type="button" class="home-button" data-terminal aria-label="返回终端" data-i18n-aria-label-zh="返回终端" data-i18n-aria-label-en="Back to terminal" title="返回终端" data-i18n-title-zh="返回终端" data-i18n-title-en="Back to terminal"></button>
      <button type="button" class="home-button primary" data-new><span data-i18n-zh="新建密钥" data-i18n-en="Create key">新建密钥</span></button></div></header>
      <div class="keychain-toolbar"><input type="search" aria-label="搜索密钥" data-i18n-aria-label-zh="搜索密钥" data-i18n-aria-label-en="Search keys" placeholder="搜索名称或指纹" data-i18n-placeholder-zh="搜索名称或指纹" data-i18n-placeholder-en="Search name or fingerprint">
      <button type="button" class="home-button" data-diagnose aria-label="一键体检密钥链" data-i18n-aria-label-zh="一键体检密钥链" data-i18n-aria-label-en="Run keychain health check" title="一键体检密钥链" data-i18n-title-zh="一键体检密钥链" data-i18n-title-en="Run keychain health check"><span data-i18n-zh="一键体检" data-i18n-en="Run health check">一键体检</span></button>
      <button type="button" class="home-button" data-refresh aria-label="刷新密钥" data-i18n-aria-label-zh="刷新密钥" data-i18n-aria-label-en="Refresh keys" title="刷新密钥" data-i18n-title-zh="刷新密钥" data-i18n-title-en="Refresh keys"></button></div>
      <p class="keychain-status" role="status" hidden></p>
      <section class="keychain-diagnostics" aria-label="密钥链体检结果" data-i18n-aria-label-zh="密钥链体检结果" data-i18n-aria-label-en="Keychain health check results" hidden></section>
      <div class="keychain-list"></div>
      <dialog class="host-dialog keychain-dialog" aria-labelledby="keychain-dialog-title"><form autocomplete="off">
        <div class="dialog-heading"><h2 id="keychain-dialog-title"><span data-i18n-zh="新建密钥" data-i18n-en="Create key">新建密钥</span></h2><button type="button" class="home-button" data-close aria-label="关闭" data-i18n-aria-label-zh="关闭" data-i18n-aria-label-en="Close" title="关闭" data-i18n-title-zh="关闭" data-i18n-title-en="Close"></button></div>
        <div class="host-form-grid">
          <label class="wide"><span data-i18n-zh="名称" data-i18n-en="Name">名称</span><input name="name" maxlength="80" required></label>
          <div class="wide keychain-key-actions"><button type="button" class="home-button" data-generate title="生成 Ed25519 密钥" data-i18n-title-zh="生成 Ed25519 密钥" data-i18n-title-en="Generate Ed25519 key"><span data-i18n-zh="生成" data-i18n-en="Generate">生成</span></button></div>
          <label class="wide"><span data-i18n-zh="私钥" data-i18n-en="Private key">私钥</span><textarea name="privateKey" rows="6" maxlength="65536" spellcheck="false" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea></label>
          <label class="wide"><span data-i18n-zh="私钥文件" data-i18n-en="Private key file">私钥文件</span><input name="file" type="file" accept=".pem,.key,.openssh,text/plain"></label>
          <label class="wide"><span data-i18n-zh="私钥口令" data-i18n-en="Key passphrase">私钥口令</span><input name="passphrase" type="password" maxlength="1024" autocomplete="off"><small class="credential-help"><span data-i18n-zh="私钥若用口令加密，请在此填写口令；未加密则留空。" data-i18n-en="If the private key is passphrase-protected, enter the passphrase here; leave blank if unencrypted.">私钥若用口令加密，请在此填写口令；未加密则留空。</span></small></label>
          <label class="wide"><span data-i18n-zh="SSH 证书（可选）" data-i18n-en="SSH certificate (optional)">SSH 证书（可选）</span><textarea name="certificate" rows="3" maxlength="65536" spellcheck="false" placeholder="ssh-ed25519-cert-v01@openssh.com AAAA..."></textarea><small class="credential-help cert-expiry-hint" data-cert-expiry hidden></small><small class="credential-help"><span data-i18n-zh="OpenSSH 用户证书（*.pub），需与私钥匹配；不使用时留空。" data-i18n-en="OpenSSH user certificate (*.pub), must match the private key; leave blank if unused.">OpenSSH 用户证书（*.pub），需与私钥匹配；不使用时留空。</span></small></label>
          <label class="wide"><span data-i18n-zh="公钥" data-i18n-en="Public key">公钥</span><textarea name="publicKey" rows="3" maxlength="16384" spellcheck="false" placeholder="ssh-ed25519 …"></textarea></label>
        </div>
        <p class="credential-help" data-key-help></p>
        <p class="host-form-error" role="alert" hidden></p>
        <div class="dialog-actions"><button type="button" class="home-button" data-close><span data-i18n-zh="取消" data-i18n-en="Cancel">取消</span></button><button class="home-button primary" type="submit"><span data-i18n-zh="保存" data-i18n-en="Save">保存</span></button></div>
      </form></dialog>`;
}
