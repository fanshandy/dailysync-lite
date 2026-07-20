# dailysync-lite

🏃 Garmin CN ↔ Global 运动数据同步工具（精简单用户版）

> 基于 [dailysync-rev](https://github.com/yanzhitao/dailysync-rev) 的精简版本。**无需注册、无需登录、无需数据库**，部署即用。

---

## ✨ 特性

- **单用户** — 只需配置一对账号（国区 + 国际区），无需多人登录
- **无需数据库** — 配置和同步记录存储在 JSON 文件，零依赖
- **一键部署** — 仅 1 个容器，docker compose up 即可
- **定时同步** — 每天 08:00 和 16:00（北京时间）自动同步
- **Web 面板** — 浏览器中配置账号、手动同步、查看记录

## 🚀 快速开始

### 1. 创建 `docker-compose.yml`

```yaml
services:
  dailysync:
    image: ghcr.io/fanshandy/dailysync-lite:latest
    container_name: dailysync
    restart: unless-stopped
    environment:
      - TZ=Asia/Shanghai
      - ENC_KEY=your-secret-key-here
    ports:
      - "9610:9610"
    volumes:
      - sync-data:/app/db

volumes:
  sync-data:
```

> 也可以直接用 Docker CLI：
> ```bash
> docker run -d --name dailysync -p 9610:9610 -v sync-data:/app/db -e TZ=Asia/Shanghai -e ENC_KEY=your-secret-key ghcr.io/fanshandy/dailysync-lite:latest
> ```

### 2. 启动

```bash
docker compose up -d
```

### 3. 打开 Web 面板

访问 `http://<你的IP>:9610`

- 填写中国区 Garmin 账号（connect.garmin.cn）
- 填写国际区 Garmin 账号（connect.garmin.com）
- 点击保存，然后点击"开始同步"

## ⚙️ 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `ENC_KEY` | `dailysync-secret-key-2024` | 密码加密密钥，建议修改 |
| `TZ` | `Asia/Shanghai` | 时区 |

## 📂 数据存储

数据保存在 Docker volume `sync-data:/app/db/` 目录下：

- `config.json` — 加密存储的 Garmin 账号密码
- `history.json` — 同步历史记录（最多 100 条）

## 📜 许可证

GPL-3.0
