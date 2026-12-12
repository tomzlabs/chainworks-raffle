# Chainworks 抽奖金库

Flap 税收代币的交易税（BNB）进入金库：10% 归开发者，90% 在 OpenSea 回购
Chainworks: OpenSea x BNB，每买到一个就按持仓加权抽给一位持币地址。

## 目录

- `contracts/src/RaffleVault.sol` 金库 `RaffleVault` 和工厂 `RaffleVaultFactory`
- `contracts/src/flap/` Flap 官方 Tax Vault V2 接口文件（原样复制，不要改）
- `contracts/src/mocks/` 测试用的代币、NFT、Seaport、VRF 替身
- `contracts/scripts/snapshot.mjs` 把持仓表变成快照（Merkle 根、每个地址的号码区间和证明）
- `contracts/test/raffle.test.mjs` 15 个测试：`npm install && npm test`
- `bot/` 回购机器人
- `web/index.html` 抽奖网页，单文件。顶部 `CONFIG.VAULT` 为空时显示示例数据

## 资金怎么分

- 金库收到的每一笔 BNB（税收、别人的捐入），10% 记给开发者地址，90% 进回购资金池。
  交易市场退回的多付款不算收入
- 开发者分成随时可以由任何人调用 `payDeveloper()` 结算，钱只会打到 `developer` 地址。
  部署时填的开发者地址：`0x37953E3F9775e20BA227a8f22C876b7cCEE20c52`
- `developer` 地址只有它自己（或 Flap guardian）能改，operator 改不了
- 回购资金池只在两处流出：`buy`（付给 Seaport）和 `draw`（付 VRF 费）。回购和开奖都动不了开发者那 10%，
  反过来开发者也拿不到那 90%

## 一轮抽奖

持有即参与，不用登记。

1. operator 调用 `commitSnapshot(区块号, Merkle 根, 总权重, 数据地址)`：按一个已经过去的区块给所有持仓 ≥ `minHolding`
   的地址拍快照。每个地址的权重等于持仓，占据 `[start, start+weight)` 一段号码，所有区间首尾相接铺满 `[0, 总权重)`
2. 公示 30 分钟。快照有错，operator 或 guardian 可以 `voidSnapshot()` 作废重来
3. 公示期过后任何人都能调用 `draw()`，向 Chainlink VRF v2.5 请求随机数（费用从回购资金池出，有上限 `maxDrawFeeWei`）。
   1 小时没有回应可以再请求一次
4. 随机数回来后，中奖号码 = 随机数 mod 总权重
5. 任何人提交中奖区间的 Merkle 证明调用 `claim(...)`，NFT 直接转到中奖地址。3 天没人提交，`expireRound()` 后奖品回到队列

快照在随机数产生之前就固定了，权重按持仓算，所以拆成多个钱包、事后转币都不改变中奖概率。

## 记录

全部存在合约里，不依赖事件日志，网页直接读：

- `recentPurchases(n)` / `purchaseCount()`：每一笔回购的 tokenId、实付 BNB、时间
- `recentRounds(n)` / `roundCount()`：每一轮的奖品、快照区块、Merkle 根、总权重、中奖号码、各阶段时间、
  结果（`stage`：4 已中奖、5 快照作废、6 过期未领）和中奖地址
- `finances()`：累计收入、开发者待付和已付、累计回购、回购资金池余额
- 同时也有事件：`Bought`、`SnapshotCommitted`、`DrawRequested`、`TicketDrawn`、`Won`、`DeveloperPaid` 等

## 需要信任 operator 的地方

- **买哪张挂单**：`buy` 只有 operator 和 Flap guardian 能调用，因为最便宜的挂单只有链下知道。合约保证单价不超过
  `maxPriceWei`、交易结束时该 NFT 必须在金库里。但上限由 operator 随时任意调整，没有限速：operator 私钥一旦泄露，
  对方可以调高上限，再把自己的 NFT 高价卖给金库，把回购资金池套走。这把私钥必须妥善保管（建议硬件钱包或多签）
- **快照是否如实**：合约没法核对快照和链上历史是否一致。快照数据公开，任何人都能按区块号重算一遍对比 Merkle 根；
  哪些地址被排除（流动池、销毁地址、金库自己）也是链下决定的，要写清楚
- **不公开快照数据**：operator 如果不公布快照数据，就没人能提交中奖证明，3 天后这一轮过期重抽。这等于 operator 可以
  否决一次结果。每一轮过期都会留在记录里
- Flap guardian 按 Flap 规定拥有和 operator 相同的权限，且无法被移除

## 部署前的确认情况

已从链上读回确认（2026-12-12）：
- NFT 合约 `0x54683e1ebcec68a60ad702082ac68338cf8949fa` 支持 ERC-721 接口（链上 `name()` 返回 `hhhdhdhhhdhh`，和 OpenSea 上的系列名不同）
- Seaport 1.6 和 VRF 包装合约在 BSC 主网、测试网的地址（见下）

还没确认：
1. Flap 把税收打进金库时给的 gas 是否足够（金库的 `receive()` 是空的，不写存储，要求最低）
2. 盲盒揭晓规则：材质取决于持有人在 OpenSea 移动端的交易量，金库持有期间揭晓会怎样还不清楚
3. 回购机器人连真实 OpenSea 接口的表现
4. 没有第三方审计

## 已部署

- BNB 主网工厂 `RaffleVaultFactory`：`0x1EEfA1F50D9D1a1F56FB0a8E7cdaCB3cC5a38918`（2026-12-12 部署；链上代码与本仓库构建结果一致，
  参数为 Chainworks NFT、Seaport 1.6、VRFV2PlusWrapper）
- 代币 BSC Chainworks Strategy（CHAINWORKS）：`0x4c605a0a12cfc69462769a3047add5e15e2e7777`，3% 买卖税，全部进金库
- 金库 `RaffleVault`：`0x980A84dE55d667aEA4dE706dAEA8ECacc8620F5b`，创建于区块 138884491（`TOKEN_START_BLOCK`）。
  链上读回：开发者 `0x37953E3F9775e20BA227a8f22C876b7cCEE20c52`，最小持仓 100,000 个代币，回购价上限 0.15 BNB，随机数费用上限 0.002 BNB
- 机器人用两个节点：发交易和普通读取走 `RPC_URL`（默认 `bsc-dataseed.binance.org`，它不支持 `eth_getLogs`）；
  拍快照读转账日志走 `LOGS_RPC_URL`（默认 `bsc-rpc.publicnode.com`，它在 GitHub 的机器上发交易会被 403 拒绝）

## 在区块浏览器上验证源码

`contracts/verify/`（网站上是 `/verify/`）里有验证用的两个文件，每次 `npm run build` 重新生成：

- `standard-input.json`：编译器的完整输入。BscScan 选 Solidity (Standard-Json-Input)，编译器 `v0.8.26+commit.8a97fa7a`，许可 MIT
- `constructor-args.txt`：工厂和金库各自的构造参数（ABI 编码）

合约名：工厂 `RaffleVault.sol:RaffleVaultFactory`，金库 `RaffleVault.sol:RaffleVault`。

## 部署步骤

用部署页面 `web/deploy.html`（线上是 `/deploy.html`），浏览器钱包签名，不需要私钥文件。支持 BNB 主网和测试网，以钱包所在网络为准。
主网上奖品固定为 Chainworks 系列，没有第 1 步和测试 NFT；部署工厂前要勾选确认。下面是测试网的步骤。

1. 部署测试奖品 NFT `TestPrizeNFT`（测试网没有 Chainworks 系列，用它代替）
2. 部署 `RaffleVaultFactory(nft, seaport, vrfWrapper)`
3. 在 Flap 发税收代币：金库工厂填第 2 步的地址，税收全部分给金库，
   `vaultData = abi.encode(address developer, uint256 minHolding, uint256 maxPriceWei, uint256 maxDrawFeeWei)`，页面会算好
4. 发币后：把 operator 换成机器人钱包（`setOperator`），测试网上铸一个测试 NFT 放进金库当奖品
5. 把金库地址填进 `web/index.html` 的 `CONFIG.VAULT`（测试网还要把 `CHAIN_ID` 改成 97、`RPC` 换成测试网节点），
   并在 GitHub 仓库的 Variables 里填 `VAULT` 和 `TOKEN_START_BLOCK`

2026-12-12 从链上读回确认过的地址（主网和测试网相同）：Seaport 1.6 `0x0000000000000068F116a894984e2DB1123eB395`，
VRFV2PlusWrapper 1.0.0 `0x471506e6ADED0b9811D05B8cAc8Db25eE839Ac94`。随机数费用约为每 1 gwei gas 价 0.00037 BNB。

## 回购机器人（`bot/`）

规则：每次只买地板价，也就是当前最便宜的那张 BNB 挂单。资金池够付（挂单价 + 一次随机数费用）就买，不够就等。
如果最便宜的那张买不成（被别人先买走、卖家撤单、接口拒绝），同一次检查里接着买下一张最便宜的，最多试 `MAX_TRIES` 张（默认 5）。
买不成的那张不会花金库的钱：发交易前先模拟一遍，模拟失败就不发；即使发出去后被人抢先，整笔交易回滚，只损失 operator 钱包的一点 gas。

- 合约里的价格上限由机器人自动跟着地板价走：地板价高过上限就调到「地板价 + 5%」，地板价跌到上限一半以下也会调回来
- 可选的 `CEILING_BNB`：不管地板价多少，单个超过这个数就不买
- 用法：`cd bot && npm install`，把 `env.example` 复制成 `.env` 填好，`npm run buyback`。默认 `DRY_RUN=1` 只打印不发交易
- 不想自己开机器：`.github/workflows/buyback.yml` 让 GitHub 每 10 分钟跑一次。在仓库 Settings → Secrets and variables → Actions 里填
  Secrets `OPENSEA_API_KEY`、`OPERATOR_PRIVATE_KEY`，Variables `VAULT`、`DRY_RUN`（填 `0` 才真买）。没填 `VAULT` 之前它不会运行。
  私有仓库每月免费额度约 2000 分钟，每 10 分钟一次大约要 4300 分钟，不够；仓库公开则不限
- `.env` 里有 OpenSea 接口密钥和 operator 私钥，只放在跑机器人的机器上，不进仓库、不进网页、不要发给任何人。
  operator 用一个专门的新钱包，里面只放 gas 钱
- 回购部分 12 个测试（先在 `contracts/` 里 `npm install && npm run build`，再在 `bot/` 里 `npm test`），在本地链加一个假的 OpenSea 接口上跑：
  正常买入、被人抢先后改买下一张、挂单失效、市场收钱不发货、接口返回的地址或价格不对、接口宕机、钱不够、超过总闸。
  **还没有连过真实的 OpenSea 接口**，接口字段是按文档写的，第一次要用 `DRY_RUN=1` 跑通再关掉

## 轮次机器人（`bot/keeper.mjs`）

自动推进每一轮，并结算开发者分成：

1. 有奖品且没有进行中的轮次：扫代币的 Transfer 日志找出所有持币地址，按快照区块读余额，生成快照，
   先把数据文件 `web/snapshots/round-N.json` 公开（推到仓库，网站上能下载），再调用 `commitSnapshot`
2. 公示 30 分钟后调用 `draw()`；随机数 1 小时没回来就再请求一次
3. 随机数回来后，用快照文件算出中奖地址的证明，调用 `claim`，NFT 转给中奖地址。
   文件如果和链上提交的 Merkle 根对不上，拒绝使用
4. 开发者分成累计到 `PAY_DEVELOPER_ABOVE_BNB`（默认 0.05 BNB）就调用 `payDeveloper()` 打给开发者地址

快照不计入的地址：金库自己、零地址、销毁地址、`EXCLUDE` 里列的地址，以及所有合约地址（流动池、路由、锁仓合约；
`EXCLUDE_CONTRACTS=0` 可关闭）。每一轮排除了谁都写在快照文件里。

需要一个支持 `eth_getLogs` 的 RPC（公共节点通常不行，要用服务商的节点），以及代币创建区块 `TOKEN_START_BLOCK`。
7 个测试在本地链上跑通了完整流程。GitHub 上每次运行先跑回购再跑它，一次运行陪完一整轮，结束时自己启动下一次运行
（不依赖 GitHub 的定时触发；定时只在链条中断时把它重新拉起来；仓库变量 `CHAIN_RUNS` 设为 `off` 可停止）：
公示期快结束就等到点立刻开奖，随机数一回来立刻发奖，发完奖立刻提交下一轮快照。

一轮最快约 32 分钟：公示期 30 分钟写死在合约里（`REVIEW_SECONDS`），已部署的金库改不了；一轮只抽一件也是合约规则。

## 还没做

- 部署脚本、测试网实测、合约审计
