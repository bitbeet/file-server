# file-server

自建文件服务:静态文件托管 + Web 上传管理界面。零第三方运行时依赖,纯 Node.js 标准库,Linux 服务器常驻(systemd)。

## 功能

- 静态文件托管,支持 `Range` 分段下载(electron-updater 差分更新需要)
- Web 管理面板(需密码登录):上传文件 / 上传整个文件夹 / 新建文件夹 / 删除
- 多级子目录,每个项目一个文件夹,互不干扰
- 下载计数(按文件持久化到 `meta.json`)
- 记录上传时间,展示为上海时区(Asia/Shanghai)
- 下载限流:每 IP 每分钟最多 3 次请求(Range 也算请求次数)
- 面板登录 + 会话 Cookie,未登录只能看到登录页、无法调用管理接口
- 下载无需鉴权,对外公开
- 路径穿越防护

## 目录结构

```
.
├── server.js              # 服务端(单文件,零依赖)
├── config.json            # 配置
├── public/
│   ├── index.html         # 管理界面(需登录)
│   └── login.html         # 登录页
├── deploy/
│   ├── deploy.js          # 一键部署到远程服务器(需 ssh2)
│   └── file-server.service  # systemd 单元
└── meta.json              # 下载计数/上传时间(自动生成)
```

## 配置(config.json)

```json
{
  "port": 8080,
  "host": "0.0.0.0",
  "dir": "/www/updates",
  "rpm": 3,
  "token": "改成随机长字符串"
}
```

| 字段 | 说明 |
| :--- | :--- |
| `port` | 监听端口 |
| `host` | 监听地址,`0.0.0.0` 允许外网访问 |
| `dir` | 文件存储目录(数据所在目录) |
| `rpm` | 下载限流,每 IP 每分钟最大请求数 |
| `token` | **管理面板登录密码**,同时也是 API 鉴权 Token |

## 本地运行

```bash
npm start
# 或 node server.js
```

访问 `http://127.0.0.1:8080/`,输入 `config.json` 里的 `token` 作为密码登录管理面板。

## 鉴权说明

- **管理面板**:访问 `/` 时未登录会显示登录页,输入 `token` 作为密码,登录后发 `session` Cookie(有效期 7 天),即可使用上传/删除/新建文件夹。
- **API**:上传(`/api/upload`)、新建(`/api/mkdir`)、删除(`/api/delete`)、列表(`/api/list`)需要鉴权。可通过 Cookie(浏览器自动带)或请求头 `Authorization: Bearer <token>`。
- **下载**:任意路径的文件下载不需要鉴权,任何人可下载。

## API

| 方法 | 路径 | 鉴权 | 说明 |
| :--- | :--- | :--- | :--- |
| POST | `/api/login` | 无(密码) | 登录,`{"password":"token"}` 成功后下发会话 Cookie |
| POST | `/api/logout` | 会话 | 退出登录 |
| GET | `/api/list?path=dir` | Token | 列目录,返回子目录+文件(含下载次数、上传时间) |
| POST | `/api/upload?filename=dir/file` | Token | 上传文件(请求体为文件原始字节) |
| POST | `/api/mkdir?path=dir` | Token | 新建文件夹 |
| DELETE | `/api/delete?filename=dir` | Token | 删除文件或目录(递归) |
| GET | `/任意路径` | 无 | 下载文件(支持 Range) |

Token 通过请求头传入:`Authorization: Bearer <token>`(或 `?token=`)。

登录示例:

```bash
curl -c cookies.txt -X POST -H "Content-Type: application/json" \
  -d '{"password":"你的token"}' \
  "http://your-host:8080/api/login"
```

上传示例(带 cookie):

```bash
curl -b cookies.txt -X POST --data-binary @latest.yml \
  "http://your-host:8080/api/upload?filename=myapp/v1.2.3/latest.yml"
```

上传示例(带 Token 头):

```bash
curl -X POST -H "Authorization: Bearer TOKEN" \
  --data-binary @latest.yml \
  "http://your-host:8080/api/upload?filename=myapp/v1.2.3/latest.yml"
```

## 部署到 Linux 服务器

前置:服务器已安装 Node.js 18+,本机已安装 npm。

```bash
npm install          # 安装 ssh2(仅部署脚本需要)
npm run deploy       # 读取 ikun-music-desktop 的服务器配置,一键部署
```

部署脚本会:

1. 停止并删除服务器上旧的 `file-server` 服务、杀掉占用目标端口的进程
2. 将 `server.js`、`config.json`、`public/` 上传到服务器 `/opt/file-server/`
3. 创建 systemd 服务 `file-server`(已设置 `Environment=TZ=Asia/Shanghai`)
4. 启动并设置开机自启

时区:上传时间显示为上海时间(Asia/Shanghai)。

常用管理命令:

```bash
systemctl status file-server
systemctl restart file-server
journalctl -u file-server -n 50
```

## 备注

- 下载限流按请求次数计(`Range` 分段请求也会计数),与下载时长无关。
- `meta.json` 与数据目录分开存储,删除文件时会同步清理对应计数。
- 服务无鉴权下载,适合作为公开的更新源;如需防护请在防火墙层控制。

