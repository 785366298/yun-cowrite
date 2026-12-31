# 栖云小站 Qiyun v1.3.0

文件有处安放，话有地方留下。

单个 Cloudflare Worker 提供中文页面、API 与文件流。前端使用原生 JavaScript、CSS 和本站插画。D1 保存元数据，Backblaze B2 私有桶存放文件，Worker 通过 S3 兼容 API 和 SigV4 签名访问，注册、留言、回复以及从网盘发帖都经过 Turnstile 校验。

**当前验收状态**　v1.3.0 MeetingWords 式单页共写：单栏纸面编辑（预览切换、无分栏）、编辑/只读双分享链接（只存哈希、可设有效期、关闭换新立即失效、noindex）、访客名字本地保存、三方行合并冲突不丢字、在线参与者与光标行、历史快照查看/恢复、导入/导出 .md（导出与正文逐字一致）、离线草稿本地保存联网自动合并、文档搜索；旧留言数据保留，真人验证不恢复。实时同步为 2.5 秒短轮询，未引入 Durable Objects，不绑卡。

**历史验收状态**　v1.2.0 新增 Muse 接驳 API（万能钥匙、删除只进回收站、7 天自动清除、审计限流），接口说明见 MUSE-API.md；本地测试 muse-api 19/19、集成 13/13、limits 26/26。两套进程内集成测试各通过 13 类场景，7 项基础检查、26 项限制与分页测试、审核探针和本地 workerd 内部绑定测试均通过。工作区已安装 Wrangler 4.177.0。沙箱禁止监听 `127.0.0.1`，测试脚本在分配回环端口时收到 `EPERM`，尚未启动 Wrangler / Miniflare 进行 HTTP 验收。未部署、未访问真实账号。命令和结果见 [progress-dev.md](progress-dev.md)。

根据 TASK.md 末尾新增的存储变更，`wrangler.toml` 使用 B2 变量，不绑定 R2。原始 R2 方案的配置单独保留在 `wrangler.r2.toml`，仅在明确选择该配置时生效。两者不会双写。已存数据不能直接靠切换配置迁移。

## 本地开发

推荐 Node.js 24 和 npm。Wrangler 4 是唯一开发依赖。使用可安装依赖、允许回环监听的本地环境，先运行以下命令。

```sh
npm install --no-audit --no-fund
export WRANGLER_SEND_METRICS=false
./node_modules/.bin/wrangler d1 migrations apply qiyun-db --local
```

开发服务器使用本地模拟 D1 与进程内临时桶。启动时仅传入虚构的本地设置令牌，不要复用任何真实凭据。以下为 Bash 示例，输入不回显。使用没有 `.env` 和 `.dev.vars` 的工作区，避免 Wrangler 读取与项目无关的变量。

```bash
mkdir -p .local/dev-home .local/dev-tmp
read -rsp '输入仅用于本地首次设置的虚构值 ' SETUP_TOKEN
printf '\n'
export SETUP_TOKEN
node --input-type=module <<'NODE'
import { spawnSync } from 'node:child_process';
const { PATH, SETUP_TOKEN } = process.env;
const result = spawnSync('npm', ['run', 'dev'], {
  stdio: 'inherit',
  env: {
    PATH, SETUP_TOKEN, HOME: process.cwd()+'/.local/dev-home',
    TMPDIR: process.cwd()+'/.local/dev-tmp', WRANGLER_SEND_METRICS:'false',
    CLOUDFLARE_INCLUDE_PROCESS_ENV:'true', TURNSTILE_BYPASS:'1', LOCAL_BUCKET:'1'
  }
});
process.exitCode = result.status ?? 1;
NODE
unset SETUP_TOKEN
```

在 `http://localhost:8787/setup` 创建管理员，随后在 `/login` 登录。保持浏览器地址的主机名一致。会话使用 `Secure` Cookie，若浏览器不接受本地 HTTP 的安全 Cookie，可使用 Wrangler 本地 HTTPS 和浏览器信任的本地证书。设置完成后可移除 `SETUP_TOKEN`。

**生产禁止配置 `TURNSTILE_BYPASS`。** 只有请求主机为 `localhost`、`127.0.0.1` 或 `[::1]` 且开关严格等于字符串 `"1"` 时才允许跳过。缺少正式配置会拒绝需要验证的操作。不要把本地服务代理到公网。

本机专用 `LOCAL_BUCKET=1` 启用临时内存桶。只用于小规模开发验证，Worker 重启或热重载时对象会丢失，本地 D1 可能仍保存先前元数据。生产不要设置该变量。在本地开发和测试中都不要注入真实存储凭据。

## 验证

| 命令 | 执行内容 |
| --- | --- |
| `npm test` | 正式集成测试。检查工作区依赖，复制代码到独立的 `.local/integration-*` 临时目录，分配回环端口，用 `wrangler d1 migrations apply qiyun-db --local --persist-to …` 跑迁移，再用 `wrangler dev --local` 启动真实 HTTP 服务。结束时停止进程并清理临时目录。环境启动失败或任一用例失败会以非零状态退出。 |
| `npm run test:local` | 补充测试。相同场景直接调用 Worker 的 `fetch` 入口，使用 Node 内置 SQLite 执行迁移和实际 SQL，通过生产 B2 适配器访问本地模拟 S3。模拟端使用 Node HMAC 独立校验 SigV4 和内容摘要，模拟版本、范围、分片、复制与删除，不启动 HTTP 服务。 |
| `npm run test:memory` | 使用与 Wrangler 本机配置相同的临时桶再跑 13 类场景，直接调用 Worker，不监听端口。 |
| `node test/checks.mjs` | 单独检查本地开关、未配置首次令牌、容量覆盖、Range、存储端点与模拟分段复制。 |
| `node test/limits.mjs` | 用原始请求流验证 JSON、分享表单、留言与网盘上传的长度限制、停止读取和失败无写入，另测留言分页边界。 |
| `node audit-scratch/adversarial-probes.mjs` 和 `node audit-scratch/route-probes.mjs` | 离线复核输入处理和路由。P01 要求无长度头的超大 JSON 返回 413，超大留言页码应返回 400。 |
| `node audit-scratch/v101-upload-scope.mjs` | 复验 L-03，检查留言与直传的临界值、拒绝时的桶写入次数和分片回执，以及重试、合并、下载和用量。 |
| `sh audit-scratch/v101-workerd.sh` | 在本地 workerd 内部绑定上验证请求流与留言长度。使用临时 SQLite 和内存桶，不监听端口。 |

原始 R2 配置另可通过 `npm test -- --r2` 运行相同的 Wrangler 验收，使用 Miniflare 模拟 R2。正式脚本不自动切换到补充模式。脚本每次随机生成设置令牌，仅经子进程环境传递。所有用户名和测试密码均为虚构，脚本不会输出请求正文、Cookie、分享 URL 或凭据。测试采用很小的容量阈值来覆盖临界状态。

13 类场景顺序如下。

1. 首次设置、关闭入口、CSRF、安全头和页面资源。
2. 邀请注册、单次使用、并发、作废和过期。
3. 带图留言、公开读取 PNG、回复、删除和图片数量。
4. 成员访问管理页面、全部网盘路由和管理 API 均被拒绝。
5. 游客可读，不能留言或上传。
6. 目录、文件上传下载、Range、重命名、搜索、回收站、恢复与彻删。
7. 8 MiB 加尾片、断点查询、缺片拒绝、下载 SHA-256 比对和中止清理。
8. 单文件分享、密码、有效期、并发次数、撤销、作用域和限速。
9. 置顶、删帖、停用、恢复、密码重置和会话失效。
10. HTML / SVG 下载隔离、伪造图片拒绝及各预览类型的响应头。
11. 成员单件及累计上限、预警、并发争用最后一字节、回收站计量及分片完成复核。
12. 留言与登录失败限速。
13. 网盘与留言双向复制、附件删除及原件独立性。

## 使用

- 首页 `/` 提供登录入口和留言摘要。管理员还可进入网盘和管理页，用量接近上限时首页会显示提醒。
- 管理员在 `/admin` 生成邀请码，有效期默认 7 天。明文只显示一次，可按编号作废。通过可信渠道单独交给受邀人，由对方在 `/register` 注册。管理员可直接为成员设置新密码。停用、重置密码都会撤销已有会话。重新启用时需要重新登录。
- `/board` 公开可读，登录后可发帖、回复、传图和附件。每条最多 3000 字、12 个附件，其中最多 9 张图。删除原帖时保留回复，已删除的引用会解除。作者可以删自己的留言。管理页的“管理留言和附件”进入留言板，管理员可在每条留言上置顶、取消置顶、删帖、单独删附件或存入网盘根目录。
- `/drive` 仅管理员可见。支持多级文件夹，删除限空目录，不能删除含未完成上传的目录。搜索按文件名跨目录匹配。文件进入回收站后分享暂停，恢复后原分享仍受有效期、次数及撤销状态约束。若原目录已删除则恢复到根目录。彻底删除同时清除关联分享。
- 浏览器依次上传多个文件，大于 8 MiB 的文件按 8 MiB 分片。刷新时本机保留一个进行中的任务编号、文件名、大小、修改时间、目录和已传片号。重新选择同一原文件后，客户端会查询服务端已传片，跳过已完成部分。可取消并清理任务。尚未完成的分片不会出现在文件列表。
- 网盘可预览常见图片、UTF-8 文本、PDF、音频和视频。文件经过 Worker 逐请求鉴权并流式返回，支持单段 Range。分享链接 `/s/<token>` 明文只在创建时显示一次，可选密码、有效天数和下载次数。在“分享管理”中撤销。打开页面不计次，点击下载后原子扣减一次，传输中途断开不退还。分享只下载整个文件。
- “发到留言板”会复制出独立的公开对象，任何人都能下载。反向“存入网盘”也创建独立对象。两份副本分别占容量，删除其中一份不会删除另一份。

## 容量、保护与数据

| 项目 | 默认值与行为 |
| --- | --- |
| 全站 | 8 GB，达到后拒绝全部文件写入。7.5 GB 起暂停成员上传，管理员可继续使用剩余额度。文本留言仍可发布。 |
| 成员 | 每个附件最大 20 MB，现存附件总计最多 500 MB。 |
| JSON 与分享表单 | JSON 最多 32 KiB，分享下载表单最多 4 KiB。按实际请求流的字节数计量，声明长度或实际大小超限均返回 413。 |
| 留言分页 | 每页 30 条，可查看第 1 至 1000 页，越界返回 400。第 1000 页不再提供下一页。 |
| 上传请求 | 留言请求含整个表单最多 32 MiB，网盘直传最多 16 MiB。前端超过 8 MiB 自动分片。上传须提供准确的 `Content-Length`，不接受 `Transfer-Encoding: chunked`。 |
| 频率 | 每个用户每分钟最多提交 6 次留言、20 个附件。失败提交也可能占用窗口。登录按用户名和 IP、分享密码按分享编号和 IP，每 10 分钟最多 5 次尝试，成功清零。 |
| 会话 | 随机 256 位令牌，7 天有效，`HttpOnly; Secure; SameSite=Lax`。退出立即删除服务端会话。 |

- Worker 在解析留言表单或写入网盘前逐块累计字节。留言和直传超过上限或声明长度时立即返回 413，正文短于声明时返回 400。每片按任务大小与片号计算应传字节数，长度不符返回 400，保留已成功上传的分片，可继续重试。
- 容量按十进制 GB、MB，分片和请求大小按二进制 MiB、KiB。`src/storage.js` 中的 `MAX`、`WARNING` 和 `MEMBER` 可调整。单件大小和留言限制在 `src/board.js`。仅本机可用 `TEST_MAX_BYTES`、`TEST_WARN_BYTES`、`TEST_MEMBER_BYTES` 下调阈值。
- D1 通过 `storage_usage` 汇总网盘、回收站与留言附件。浏览器发送小文件和留言附件前通过上传检查接口确认额度，大文件在创建分片任务时检查。Worker 在上传或复制写入 私有桶前再次检查余额，分片完成前再核验，最终 INSERT 以同一条 SQL 的条件检查防止并发超发。待完成分片和待物理清理对象不计入逻辑用量，实际存储计费可能暂时较高。
- 密码和分享密码使用 WebCrypto PBKDF2-SHA-256、独立随机盐、100000 次迭代。邀请码、分享令牌和会话令牌只保存 SHA-256 摘要。首次令牌由环境提供，比较定长摘要时使用恒定时间函数。资源 ID 使用随机 UUID，时间为 Unix 秒。
- 写 API 要求 `X-Qiyun: 1` 并拒绝跨站来源，分享下载使用同源原生 POST 表单并严格检查 Origin。站点设置 CSP、nosniff 和仅发送源站的 Referrer 策略。SVG、HTML 及不识别的文件以附件和沙箱 CSP 下载。存储服务不提供公开 URL。
- 每天 04:17 UTC 的定时任务清理过期会话、过期限速、失败的对象删除和创建超过 6 天的分片任务。在 B2 上为未完成的大文件设置过期清理，并定期检查隐藏文件和历史版本的实际占用。

## 将来部署时的操作说明

以下步骤仅供获得授权的维护者在目标环境执行。本次未执行任何远端操作。`npm run deploy` 是提示占位。

1. 创建 D1 数据库 `qiyun-db`。把 `wrangler.toml` 的全零 `database_id` 替换成实际数据库 ID，保留绑定名 `DB` 与 `ASSETS`。在目标环境备份已有数据，用 `wrangler d1 migrations apply qiyun-db --remote` 应用迁移。
2. 在 Backblaze B2 创建 **私有** 桶。创建只限该桶的应用密钥，允许读取、写入、复制、处理分片、删除指定文件版本，避免使用全账号主密钥。桶保持私有，不给对象分配公开 URL。按控制台显示的 S3 端点填入 `[vars]` 下的 `B2_BUCKET`、`B2_REGION` 和 `B2_ENDPOINT`。端点格式为 `https://s3.<区域>.backblazeb2.com`，不含桶名和路径。生产请求仅允许此区域对应的 HTTPS 主机，禁止跟随重定向。
3. 为目标域名创建 Turnstile 组件。将公开站点键填入 `TURNSTILE_SITE_KEY`。在 Cloudflare 中配置四个加密 Secret，分别为应用密钥编号 `B2_KEY_ID`、应用密钥 `B2_APP_KEY`、人机验证密钥 `TURNSTILE_SECRET` 及高熵一次性 `SETUP_TOKEN`。可使用控制台或 `wrangler secret put` 的交互输入，禁止将值写入源码、配置或命令行参数。不要设置本地开关和测试容量变量。
4. 启用 `wrangler.toml` 顶部 `your-domain.example.com` 的自定义域名注释行。核实 DNS、HTTPS、私有桶和 Secret 就绪后由维护者使用 `wrangler deploy` 发布。关闭或脱敏包含分享路径、请求头及正文的代理日志、访问日志和追踪。
5. 在 HTTPS 的 `/setup` 输入一次性令牌并自设管理员用户名和密码。确认再次访问已关闭，再移除 `SETUP_TOKEN`。登录后检查邀请、真实 Turnstile、上传、分片、复制、下载和指定版本删除。核实 B2 实际用量、历史版本和生命周期规则。8 GB 业务上限不能保证任何第三方服务均不产生费用。

## 已知限制与未测部分

- 本地 workerd 已通过内部绑定测试。沙箱回环监听受限，尚未完成 Wrangler / Miniflare D1 的 HTTP 验证，也未测试真实 B2、R2、Turnstile、生产域名、远程资源和定时任务触发。没有可用浏览器，尚未实测桌面与手机排版、Canvas、播放器拖动、PDF 插件、Cookie 行为及刷新续传交互。
- 留言图片在浏览器端用 Canvas 重编码为最长边 1920、质量 0.82 的 JPEG，透明背景变白，动态图只保留一帧。原图 EXIF 不会被复制。服务端校验常用格式的文件签名，不能保证绕开浏览器上传的文件已去除元数据。网盘发帖按原始字节复制，发布前请检查其中的隐私信息。
- 服务端按文件头识别 PNG、JPEG、GIF、WebP 和常见媒体，预览还取决于浏览器解码能力。文件头检查不提供病毒扫描。网盘和管理列表面向小规模个人使用，未做海量数据压测。超过 4 GB 的对象使用分段桶内复制，需要多次 S3 请求，未实传 GB 级文件。
- 对象存储和 D1 无跨服务事务。常规失败会回滚记录或清理对象，删除失败进入重试队列。进程遭强制终止、跨服务超时等极端情况仍可能需要核对对象和元数据。续传依赖同一浏览器的 localStorage 以及未被修改的原文件。
