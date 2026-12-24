# 桌面采集器凭据存储与授权绑定

## Decision

桌面采集令牌存入操作系统凭据存储（macOS Keychain、Windows Credential Manager、Linux Secret Service），SQLite 的 `collector_auth` 只保留 API 地址与账号标签。旧版本写入的明文令牌在读取时迁移进凭据存储，列值清空并以 `secure_delete` + `VACUUM` 重写数据库文件，自由页中不留明文。

网页授权改为一次性码绑定本机桌面会话：采集器生成 verifier 并只把其 SHA-256 challenge 经浏览器传给授权页；授权页展示请求设备、权限范围与授权指纹，要求用户明确确认后，服务端签发 120 秒有效、只能使用一次的授权码回传本机回调。令牌由采集器凭 verifier 直接向服务端兑换，授权链接被借用或伪造时，攻击者没有 verifier，拿不到令牌。

## Consequences

授权页链接超过 3 分钟即失效，需回到采集器重新发起。系统凭据存储不可用时登录保存会报错，不再回退到明文落盘。
