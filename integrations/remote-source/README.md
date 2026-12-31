# 医院源码交换

## 2.3 精简版

[升级、服务启停与取码步骤](使用说明-2.3.txt)

- 医院端使用「院内源码助手」，开发电脑使用「云端收件」。只有医院端程序放进对外 ZIP。两端沿用原有 2.2 配对，Orca 可独立按需求取码。
- 右上角「启动 Windows 服务」仅对已配对项目显示。沿用 SourceIntakeHospitalV2 和 LocalService，同一台电脑只管理一个配对项目。服务接管后窗口停止领取任务，手动预览和推送仍可用。
- 院端主动推送按批次保留，直到开发端落盘、复核并确认收取。启动中转时同步取消现存待收推送的截止时间。撤销设备或接收权限仍会清理相应批次。云端收件箱满时拒绝新批次，不挤掉未收批次。
- 开发电脑点「远程拉取」可以直接指定文件。主动请求与 Orca 仍走原 v2 限时任务流程，按设备记住本地待收请求，重试沿用原任务编号。新中转的 `/source-exchange/v2/ping` 返回 `pushRetention=until_ack`。
- 在 Windows 仓库根目录运行 `python -X utf8 scripts/build-simple.py --out release/院端构建-2.3.0`，选用尚未创建的输出目录。构建器分开核对两端包内模块，并运行离线启动自检。
- 在本目录运行 `python -X utf8 -B check_windows.py`。测试使用回环中转、模拟 Atelier 和模拟 Windows 服务管理器。真机验收请在医院端启动服务，关窗后远程读取一个已知文件，再在下一次正常重启后复验，最后核实停用与保留配对。

## 历史版本

[Windows 统一包](院内源码助手-2.1.0-Windows统一包.zip) · [SHA-256](院内源码助手-2.1.0-Windows统一包.zip.sha256)

> **2.1.0 新增**：沿用 `/source-exchange/v2` 与 2.0 路由队列（不恢复云端已停用 v1），新增院内自主申请→现场核验码与管理身份审批→插件后台 X25519/AES-GCM 密封 routeKey + Ed25519 签发签名下发（routeKey 永不到云端）→院端 DPAPI 持久化并自动上线（服务自启或前台免安装，断网/重启自动恢复）→插件自动写入受保护路由配置并刷新拉取列表。插件与 Web 共用面板新增“医院管理”页（待审数、在线状态、核验通过/拒绝原因、标准名保留原申请、停用/撤销、多院区多环境、新设备显式替换、重复审批恢复、项目目录绑定与防串院）。管理令牌只存服务端哈希、只放管理端本机受保护 `admin.json`，不进前端或院内包。
>
> - 2.1 部署、首次管理身份开通、回退与精确契约：[../../docs/部署与回退-2.1.md](../../docs/部署与回退-2.1.md)；院内说明：[使用说明-2.1.txt](使用说明-2.1.txt)
> - 本地 2.1 测试：`python -X utf8 -m unittest test_v21`；全链路模拟：`python -X utf8 simulate-v21.py`；插件侧 `cd ../../plugin && node --test test/remote-v2-admin.test.mjs test/remote-v2-client.test.mjs`。
>
> 下文保留 2.0 配对和 1.2 手动模式的历史说明。当前中转已停用 v1，请使用 2.1 注册。


> **2.0 新增**：院内端保留原 1.2 手动窗口与 `relay.py` v1 接口不变，新增独立 `/source-exchange/v2/` 多路由密文中转（SQLite、服务端 `admin_v2.py` 只发令牌与策略摘要、离线 `client_packager_v2.py` 封装 routeKey 与 `.sib2`、按路由与提交凭据绑定的任务队列、撤销/停用即清理旧任务与结果密文、云端只记任务/计数/身份审计而文件名明细留院内本地审计、端到端 AES-256-GCM/HKDF）、医院预批准白名单与严格四元组注册核对（默认拒绝、展开前后校验、策略指纹锁定）、Windows DPAPI 用户/机器域凭据交接与纯 ctypes Windows 服务（`LocalService` 最小权限、Program Files 受保护程序目录与 DACL/哈希校验、开机自启、可停用/卸载，无入站端口），以及插件“2.0 无人值守 / 1.2 手动接收”双模式入口（路由/环境/在线状态、一键提交、进度跟踪、请求范围核验、单批次隔离与 1.2 双向检查、清屏/切项目防串单、自动下载校验入待导入清单、确认后云端清密文）。
>
> - 院内操作指南：[使用说明-2.0.txt](使用说明-2.0.txt)
> - 三端部署/回退/命令/边界说明：[../../docs/部署与回退-2.0.md](../../docs/部署与回退-2.0.md)
> - 可复现本地打包（无需 git 提交、不含真实配置）：`python ../../scripts/build-v2-packages.py --out ../../dist --verify`
> - 本地隔离测试：在本目录执行 `python -X utf8 -m unittest test_v2`、`python -X utf8 simulate-v2.py ../../plugin`；插件侧 `cd ../../plugin && node --test test/remote-v2-client.test.mjs test/panel-remote-v2.test.mjs`。
>
> 下文为原 1.2 手动版说明，保持有效。

## 原 1.2 手动版说明


接收端将需求清单加密后 PUT 到 request/{expiresAt}。院内手动接收，GET request 需要发布身份。服务只保存最近一份需求清单密文，保留 15 分钟。医院项目与命名空间一致才可填入，仍需院内人员核对环境并主动读取、预览、发布。前缀查询只使用固定参数化目录查询。

## Windows 绿色版

[下载院内源码助手 1.2](院内源码助手-1.2-绿色版.zip) · [操作指南](使用说明.txt)

ZIP SHA-256 为 41cad1fd0242546b035d36a3fa84b4b56cbe4158f625270816e926990dc2e38b。

解压到可写目录，打开院内源码助手.exe。使用测试连接获取命名空间，保存连接后，同一 Windows 用户可复用密码。公开包不含发布绑定。首次接收清单或发布前，向授权管理员单独领取 1.2 版 发布绑定.sib，放在程序旁。不要上传该文件或复制其他终端的绑定。

本机在源码导入面板发送医院项目、命名空间和文件名。院内端接收后，可用“展开匹配”检查当前目录中的结果，例如输入 app/web/demo*。核对文件和环境后点“读取并预览”，再授权发布。本机获取清单并选择文件导入。UTF-16/32（带 BOM）和 GB18030 远程文本转换为 UTF-8 工作副本，原始快照保留原字节。

## 绑定与服务

站点部署、签发和升级脚本由服务管理员私下保管。程序使用预配置的交换地址，仅限已获授权的环境使用。独立部署需要在两端源码中配置自己的服务地址并重新构建。
发布绑定.sib 含随机激活凭证和加密的发布身份。服务器 StateDirectory 存放随机解封密钥，首次 POST activate 将凭证锁定到随机设备秘密的摘要，之后仅原设备可重试。发布身份与 Studio 密码用当前用户 DPAPI 保护，保存在 %LOCALAPPDATA%/SourceIntake/Hospital。压缩包未启用前须保密。已启用设备共用同一接收人发布身份，不能隔离不同机构；绑定丢失或泄露时轮换双方凭据。每套服务仅用于同一授权范围。
验证用 python simulate-v12.py ../../plugin、python simulate-cert-ui.py、python verify-panel.py ../../plugin。

## 组件

- hospital.py 和 exchange.py 为绿色版 Windows 程序。Python 3.13、Tk 和 cryptography 48。PyInstaller 6.22.3 已测。构建命令为 `python -m PyInstaller --onefile --windowed --name 院内源码助手 hospital.py`。构建目录不要包含配置和绑定文件。
- relay.py 仅依赖 Python 3.11 标准库，回环监听，前端 Nginx 负责 HTTPS。部署凭据与源码分开管理。
- provision.py 仅在首次绑定时由接收人运行一次，已存在配置会停止。Windows 个人目录 .source-intake 下的 remote-reader.json 仅供插件服务读取。exchange-keys 下的旧版密钥仅在接收端用于签发。丢失应停用服务并轮换双方凭据和共享密钥。云服务不存储明文角色令牌。
- plugin/remote-reader.mjs 在接收端验证加密内容、批次、名称、大小及文件摘要。文件解密入本机临时目录，正常关闭插件服务会清理，异常退出可能残留。完成导入的项目和批次原件另行保留。

## 联调

在本目录执行 `python -X utf8 simulate.py ../../plugin` 和 `python -X utf8 simulate-ui.py`。模拟使用隔离的回环服务、合成源码和临时项目。追加 --live 会在已绑定的真实服务发布合成源码，需先确认无活动批次。测试结束撤销，异常中断时等待过期。

## 服务边界

固定 443 入口 /source-exchange/v1/。仅发布者可 PUT snapshot 及 DELETE snapshot/{session}，接收者凭独立随机令牌 GET manifest 及 files/{session}/{id}。清单和文件均以 AES-256-GCM 加密，关联数据绑定资源路径。服务器单批内存保留密文和不透明 ID、到期时间，最多 15 分钟，不保留源码历史。云服务仍可观察到时间、大小与连接地址。密钥由双方线下绑定，保护好本机文件及终端。服务器不可代表任意一方执行数据库读写。

## 运维

查看 si-exchange.service 状态和 nginx 配置校验结果。交换服务只使用 127.0.0.1:18794。遇到风险可独立停用 si-exchange.service，保留专用 location 可避免请求落到其他服务。在停用客户端后，按需移除新增站点片段并验证 nginx -t 后平滑加载。勿整体恢复旧站点目录覆盖后续修改。未授权时 GET manifest 应为 403，已认证且无批次时为 404。重启交换服务会清空当前批次。
