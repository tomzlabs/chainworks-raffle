# Chainworks 抽奖金库

Flap 税收代币的交易税（BNB）进入金库，金库在 OpenSea 回购 Chainworks: OpenSea x BNB，
每买到一个就抽给一位已登记且持仓达标的持币地址。

## 目录

- `contracts/src/RaffleVault.sol` 金库 `RaffleVault` 和工厂 `RaffleVaultFactory`
- `contracts/src/flap/` Flap 官方 Tax Vault V2 接口文件（原样复制，不要改）
- `contracts/src/mocks/` 测试用的代币、NFT、Seaport、VRF 替身
- `contracts/test/raffle.test.mjs` 10 个测试：`npm install && npm test`
- `web/index.html` 抽奖网页，单文件。顶部 `CONFIG.VAULT` 为空时显示示例数据

## 规则

- 登记一次（`register`），之后每轮自动参与；登记和开奖时都要求持仓 ≥ `minHolding`
- 开奖时抽到的地址如果持仓不够，会被移出名单并顺延下一个（最多试 12 个）
- 任何人都能在有奖品时调用 `draw`，随机数来自 Chainlink VRF v2.5（用金库里的 BNB 付费）
- 等待随机数期间名单冻结；1 小时没有回应可以 `cancelStaleDraw`
- 中奖 NFT 直接转给中奖地址，中奖后仍在名单里

## 谁能做什么

- 没有任何函数能把 BNB 转给某个地址。BNB 只在 `buy`（付给 Seaport）和 `draw`（付 VRF 费）里流出
- `buy` 只有 operator（发币人）和 Flap guardian 能调用，因为最便宜的挂单只有链下知道。
  合约保证：单价不超过 `maxPriceWei`，且交易结束时该 NFT 必须在金库里，否则整笔回滚
- **需要信任 operator 的地方**：在价格上限以内，operator 选哪张挂单合约管不了。
  上限由 operator 随时任意调整，没有限速。也就是说 operator 的私钥一旦泄露，对方可以把上限调高、
  再把自己的 NFT 高价卖给金库，把池子里的 BNB 套走。这把私钥必须妥善保管（建议用硬件钱包或多签）
- Flap guardian 按 Flap 规定拥有和 operator 相同的权限，且无法被移除

## 部署前必须确认（都还没在链上验证过）

1. NFT 合约 `0x54683e1ebcec68a60ad702082ac68338cf8949fa` 是 ERC-721（合约按 ERC-721 写的）
2. Seaport 在 BSC 上的地址（1.6 通用地址是 `0x0000000000000068F116a894984e2DB1123eB395`），以及 OpenSea 对这个系列实际用的版本
3. Chainlink VRF v2.5 Wrapper 地址：文档列的 BSC 主网是 `0x471506e6ADED0b9811D05B8cAc8Db25eE839Ac94`，
   测试网在我读到的页面里显示成同一个地址，很可能有误，以 docs.chain.link 为准
4. 盲盒揭晓规则：材质取决于持有人在 OpenSea 移动端的交易量，金库持有期间揭晓会怎样还不清楚

## 部署步骤

1. 部署 `RaffleVaultFactory(nft, seaport, vrfWrapper)`
2. 在 Flap 发税收代币，选自己的工厂，参数填 `minHolding` 和 `maxPriceWei`
3. 把金库地址填进 `web/index.html` 的 `CONFIG.VAULT`，网页放到自己的站点

## 还没做

- 回购机器人：从 OpenSea 接口取最低挂单的成交数据（fulfiller 填金库地址），调用 `buy(tokenId, price, calldata)`
- 部署脚本、测试网实测、合约审计
