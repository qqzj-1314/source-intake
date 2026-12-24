# 医院授权源码交换 1.2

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
