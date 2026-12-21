# 部署 YunGuo（云果）中转服务

下列服务名和路径用于新安装。已有部署升级时，沿用现有服务名、安装目录、配置、StateDirectory 和数据库位置，避免启动第二套服务或创建空库。公开接口路径保持不变。

生产服务使用 `https://app.wands.hk/api/bridge/v1/`。中转在服务器回环地址 `127.0.0.1:17327` 监听，已有 Nginx 终止 TLS。同机 WANDS App 在 `127.0.0.1:24765` 提供 `/users` 和 `/auth/verify`。Relay 不需要 Supabase 密钥、用户密码、刷新令牌或管理员令牌。成员登录见[使用说明](../README.md#用-wands-账号接入)。

## 服务端文件

| 文件 | 用途 |
| --- | --- |
| `/opt/yunguo-relay/releases/<版本>/relay/` | 独立 Node.js 服务与手机授权静态资源，`current` 软链接指向版本目录 |
| `/etc/yunguo-relay/config.json` | 从 [配置模板](relay.example.json) 创建。填写生产共享账号 UUID 排除列表，不存入仓库 |
| `/etc/systemd/system/yunguo-relay.service` | [systemd 单元](yunguo-relay.service)，以动态非特权用户运行 |
| `/var/lib/yunguo-relay/relay.sqlite` | 委托、事件、发布目录、设备凭据摘要和去重信息。目录权限 0700，保留 WAL 和 SHM |
| `/etc/nginx/conf.d/yunguo-limit.conf` | [HTTP 级请求速率区](yunguo-limit.conf)，仅本服务使用 |
| `/etc/nginx/snippets/yunguo.conf` | [反向代理](yunguo.conf)，仅在 `app.wands.hk` 的 HTTPS server 中 include |

## 安装和更新

1. 使用带内置 SQLite 的 Node.js 22.14 或更高版本。在构建机执行 `npm ci --ignore-scripts` 和 `npm test`，再执行 `node bin/stage-relay.mjs <新建或空的发布目录>`。将产物中的整个 `relay/` 同步到新版本目录，包含手机授权页、Vue 和 WANDS SDK。服务端不需要安装桌面端代码、工作 Agent、技能或 npm 依赖。
2. 仅首次安装时创建配置和 systemd 单元。核对官方共享账号对应的 UUID，加入 `wandsExcludeIds`。更新时保留已有配置和数据库。身份、群组和目录规则见[Relay 说明](../relay/README.md#正式-wands-身份认证)。
3. 记录上一版 `readlink -f /opt/yunguo-relay/current`，将新软链接通过同目录的 `mv -T` 切换到 `current`。执行 `systemctl daemon-reload`。首次执行 `systemctl enable --now yunguo-relay`，更新时执行 `systemctl restart yunguo-relay`。
4. 确认 `systemctl is-active yunguo-relay`，回环访问 `/v1/me` 在没有令牌时应返回 JSON 和 HTTP 401。确认端口未直接暴露。仅首次部署或调整入口时备份原 Nginx 站点文件，安装两个配置片段，在 TLS 站点内加入 `include /etc/nginx/snippets/yunguo.conf;`。执行 `nginx -t`，成功后 `systemctl reload nginx`。不要在 HTTP 端口处理认证请求。
5. 从外部验证 HTTPS。匿名访问 `/api/bridge/v1/me` 应为 401，已登录但不在组或共享账号为 403，在组个人账号应返回自己的 UUID、姓名和组。检查 `/api/bridge/mobile/` 与页面静态资源返回 200，原有站点和 `/api/users` 仍正常。手机页面直接使用同源的 `/api/auth/login`，只在授权页输入登录凭据，不写入命令行或日志。

若版本验证失败，将软链接切回上一版并重启该单元。如果改动过 Nginx 则恢复备份及对应片段，通过语法检查后平滑重载。保留数据库，避免因还原过期状态而重放外部任务。备份时使用 SQLite 在线备份或停服后整体备份。数据库含委托正文，限制备份访问。默认保留记录，可按[数据保留规则](../relay/README.md#投递和数据保留)设置期限。
