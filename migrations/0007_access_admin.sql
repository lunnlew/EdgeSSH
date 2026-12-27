-- Cloudflare Access 模式在 Worker 侧固定管理员邮箱，避免 Access 策略被放宽后被任意身份接管。
ALTER TABLE workspace_state ADD COLUMN access_admin_email TEXT;
