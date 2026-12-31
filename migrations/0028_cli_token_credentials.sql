-- 主机凭据读取权限收紧：为已有且含 connect/exec/sftp 的 CLI 令牌回填 credentials，
-- 保持旧令牌的连接与备份行为不变；manage 已覆盖全部操作，无需回填。
UPDATE cli_tokens
SET actions = (
  SELECT json_group_array(value)
  FROM (
    SELECT value, CASE value
      WHEN 'read' THEN 0
      WHEN 'connect' THEN 1
      WHEN 'exec' THEN 2
      WHEN 'sftp' THEN 3
      WHEN 'credentials' THEN 4
      WHEN 'manage' THEN 5
      ELSE 6
    END AS ord
    FROM (
      SELECT value FROM json_each(cli_tokens.actions)
      UNION
      SELECT 'credentials'
    )
    ORDER BY ord
  )
)
WHERE CASE WHEN json_valid(actions)
  THEN EXISTS (SELECT 1 FROM json_each(actions) WHERE value IN ('connect', 'exec', 'sftp'))
    AND NOT EXISTS (SELECT 1 FROM json_each(actions) WHERE value = 'credentials')
  ELSE 0
END = 1;
