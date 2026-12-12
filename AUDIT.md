# Chainworks 抽奖金库：审计材料

提交审计的是一个 Flap Tax Vault V2 金库工厂和它创建的一个金库，均已部署在 BNB 主网并在运行。

## 1. 合约地址（BNB Chain，chainId 56）

| 合约 | 地址 |
|---|---|
| 金库工厂 `RaffleVaultFactory` | `0x1EEfA1F50D9D1a1F56FB0a8E7cdaCB3cC5a38918` |
| 金库 `RaffleVault` | `0x980A84dE55d667aEA4dE706dAEA8ECacc8620F5b` |
| 税收代币 BSC Chainworks Strategy（CHAINWORKS） | `0x4c605a0a12cfc69462769a3047add5e15e2e7777` |

金库由 Flap VaultPortal 在发币交易 `0x853b6e337a87fe180b6084881ea470f745441d6ebcc43e31a7b81045c737510d`（区块 138884491）中通过工厂创建。代币为 3% 买卖税，全部分给金库。

金库依赖的外部合约（构造时写死，工厂的三个 immutable）：

| 用途 | 地址 |
|---|---|
| 奖品 NFT：Chainworks: OpenSea x BNB（ERC-721） | `0x54683e1ebcec68a60ad702082ac68338cf8949fa` |
| Seaport 1.6 | `0x0000000000000068F116a894984e2DB1123eB395` |
| Chainlink VRFV2PlusWrapper 1.0.0（原生币付费） | `0x471506e6ADED0b9811D05B8cAc8Db25eE839Ac94` |

金库创建参数（已从链上读回）：developer `0x37953E3F9775e20BA227a8f22C876b7cCEE20c52`，minHolding 100,000 枚（1e23），
maxPriceWei 初始 0.15 BNB，maxDrawFeeWei 0.002 BNB。operator 初始为发币地址 `0x37953E3F9775e20BA227a8f22C876b7cCEE20c52`。

## 2. 源码与验证

- 仓库（公开）：https://github.com/tomzlabs/chainworks-raffle
- 审计范围：`contracts/src/RaffleVault.sol`（659 行，含 `RaffleVault` 和 `RaffleVaultFactory`），
  SHA-256 `002f78d5f9287eb95eb008e53262d9d34dd7d0c7170a88a0d4892b7056821248`，部署后未改动（最后修改于提交 `cf600c9`）
- 不在范围内：`contracts/src/flap/`（Flap 官方接口文件，原样复制）、`contracts/src/mocks/`、`contracts/src/test/`
- 编译器 solc `0.8.26+commit.8a97fa7a`，optimizer 开启 runs=200，evmVersion `paris`，许可 MIT
- 源码已在 Sourcify 验证，两个合约均为 exact match（创建字节码和运行字节码都一致）：
  - https://repo.sourcify.dev/56/0x1EEfA1F50D9D1a1F56FB0a8E7cdaCB3cC5a38918
  - https://repo.sourcify.dev/56/0x980A84dE55d667aEA4dE706dAEA8ECacc8620F5b
- BscScan 上尚未显示验证（Sourcify 转交时对方返回当日提交上限）。`contracts/verify/` 里有完整的
  Standard-Json-Input 和两个合约的构造参数，可直接用于 BscScan 验证
- 复现构建：`cd contracts && npm install && npm run build`；测试（15 项）：先 `cd bot && npm install`（测试用到其中的快照生成代码），再回到 `contracts` 运行 `npm test`

## 3. 做什么

1. 税收 BNB 进入金库。每笔收入的 10%（`DEVELOPER_SHARE_BPS = 1000`）记给 developer，任何人可调用 `payDeveloper()` 结算到 developer 地址；
   其余 90% 是回购资金池
2. operator 调用 `buy(tokenId, priceWei, seaportCall)`，用资金池通过 Seaport 买入该系列的一个 NFT，成为待抽奖品
3. operator 调用 `commitSnapshot(block, root, totalWeight, dataURI)` 提交持仓快照的 Merkle 根，开启一轮，奖品为队列末尾的一件
4. 公示 30 分钟后任何人可调用 `draw()`，向 Chainlink VRF 请求一个随机数（费用从资金池出）
5. VRF 回调 `rawFulfillRandomWords` 确定中奖号码 = 随机数 mod totalWeight
6. 任何人提交中奖区间的 Merkle 证明调用 `claim(holder, start, weight, proof)`，NFT 转给 holder
7. 3 天无人 claim 可 `expireRound()`，奖品回到队列

## 4. 角色与权限

| 角色 | 能做什么 |
|---|---|
| operator（可由自己或 guardian 更换） | `buy`、`commitSnapshot`、`voidSnapshot`（仅公示期内）、`setMaxPrice`、`setMaxDrawFee`、`setOperator`、`proposeVrfWrapper` / `applyVrfWrapper`（7 天延迟） |
| guardian（Flap 指定，immutable） | 与 operator 相同，另可 `setDeveloper` |
| developer | `setDeveloper`；被动接收 10% |
| 任何人 | `draw`、`claim`、`expireRound`、`addPrize`（把已在金库的该系列 NFT 登记为奖品）、`payDeveloper` |

没有 owner、没有升级代理、没有暂停、没有任何把 BNB 转给任意地址或把 NFT 转给非中奖地址的函数。

## 5. 合约里保证的事

- BNB 只有三个出口：`buy` 付给写死的 Seaport 地址、`draw` 付给 VRF wrapper、`payDeveloper` 付给 developer（且只付已记账的 10%）
- `buy`：价格 ≤ `maxPriceWei`；调用选择器限于 Seaport 的四个 fulfil 入口；调用前金库不持有该 tokenId、调用后必须持有，否则回滚；
  买完资金池至少留下 `maxDrawFeeWei`；实付按余额差计，退款不计为收入
- 开奖费用 ≤ `maxDrawFeeWei`
- 快照在随机数请求之前提交，且公示期内才能作废；随机数请求发出后不能作废
- `claim` 的 NFT 只会转给证明里的 holder；状态先更新再转账；`nonReentrant`
- VRF 回调只接受当前 wrapper、当前 requestId，且不会因业务条件回滚；回调 gas 上限 120,000（实测约 6.5 万）

## 6. 已知的信任点和局限（请重点看）

1. **operator 可以调高 `maxPriceWei`，没有限速。** operator 私钥泄露时，攻击者可以调高上限，再让金库高价买入自己挂的 NFT，套走资金池。这是有意保留的灵活性（NFT 涨价时要能跟上），风险在于私钥保管
2. **快照在链下生成，合约不验证。** 合约只存 Merkle 根。入选规则（余额 ≥ minHolding、排除哪些地址）由 operator 的程序决定；
   每轮的完整名单公开在 `https://chainworks-raffle-web.vercel.app/snapshots/round-N.json`，可按区块号复算
3. **operator 可以否决一次结果。** 不公布快照数据则无人能 claim，3 天后该轮过期重抽。过期会留在链上记录里
4. **卖出后仍保留当轮机会。** 权重取快照区块的余额，之后 30 分钟内卖出不影响当轮。3% + 3% 的税使专门为此买卖不划算，但合约不在 claim 时复查余额
5. **`draw()` 在 gas 估算下会回滚。** VRF 费用按 `tx.gasprice` 计算，`eth_estimateGas` / `eth_call` 不带 gasPrice 时费用为 0，触发 `FeeUnavailable`。
   调用方必须显式给出 gasPrice 和 gasLimit。网页和机器人已这样处理；直接在区块浏览器上调用可能失败
6. **开发者分成是惰性记账。** `receive()` 为空，收入在下一次 `buy` / `draw` / `payDeveloper` 时按余额差计入。
   因此 `buy` 之外到账的 Seaport 退款或他人转入也会按收入拆 10%
7. **一次只能进行一轮，一轮一件奖品，公示期固定 30 分钟**（`REVIEW_SECONDS`），均不可改
8. **guardian 权限等同 operator**，这是 Flap V2 金库规范的要求

## 7. 运行以来的两处链下问题（合约未受影响）

- 快照程序曾把带 EIP-7702 委托标记（代码为 `0xef0100` + 地址，23 字节）的普通钱包当作合约排除。第 1、2 轮受此影响，
  第 3 轮在公示期内作废重拍，自第 4 轮起已修正
- 第 1 轮开奖前，网页和机器人未显式设置 gasPrice，导致 `draw()` 在估算阶段失败（见上面第 5 点），已修正

## 8. 链下部分（不在审计范围，供参考）

- `bot/`：回购机器人（只买最便宜的 BNB 挂单，买不成换下一张）和轮次机器人（拍快照、开奖、发奖、结算开发者分成），由 GitHub Actions 运行
- `web/index.html`：只读网页，数据直接读自金库合约；每轮的快照数据和交易哈希在 `web/snapshots/`

## 9. 测试情况

- 合约：15 项单元测试（本地 EVM），覆盖买入限制与记账、完整一轮、按号码区间中奖、作废、费用上限与重复请求、过期、NFT 转账失败不丢奖、VRF 更换延迟、开发者分成、记录
- 主网：截至 2026-12-12 已完成 2 轮开奖发奖、1 轮作废、多笔回购，行为与预期一致
- 未做过第三方审计，这是第一次提交
