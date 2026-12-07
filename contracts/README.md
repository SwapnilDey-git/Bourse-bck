# Contracts

## BourseFeeSplitter

Splits Bourse's spot trading fees without anyone holding the Treasury's key.

Today a trader's wallet sends the 1% spot fee in USDG to `SPOT_FEE_ADDRESS`. Point that at a
deployed splitter instead: the trader's transfer is unchanged (still one transfer, one
signature), and `split(USDG)` sends everything the contract holds **40% to Buybacks, 60% to
Treasury**, the two addresses fixed when it's deployed.

- No owner, no admin, no withdraw, no upgrade. Money can only leave to Buybacks or Treasury.
- Anyone can call `split`. Whoever calls it pays a little gas and nothing else, so the key that
  triggers it needs no trust.
- Rounding remainders go to Treasury, so the contract is always empty after a split.
- ETH sent to it is refused.
- To change an address or the share, deploy a new one and repoint `SPOT_FEE_ADDRESS`.

The app's fee recording (bourse-app `api/trading/spot/fill`) checks the trader's transfer went
to `SPOT_FEE_ADDRESS`, so it keeps working with the contract's address there, unchanged.

### Build and test

Needs [Foundry](https://book.getfoundry.sh/getting-started/installation).

```bash
cd contracts
forge build
forge test -vv
```

### Deploy to Robinhood Chain (chain 4663)

Needs a deployer wallet with a little ETH on Robinhood Chain for gas (deploying costs cents).
The deployer gets no rights over the contract.

```bash
cd contracts
forge create src/BourseFeeSplitter.sol:BourseFeeSplitter \
  --rpc-url robinhood \
  --interactive \
  --broadcast \
  --constructor-args 0x8F511Ea992E10EDEad54E1067F2c89Fd59Da9224 0x5c0fFD44632a3e0da485A954762843A0BE00760d
#                    ^ Buybacks                                 ^ Treasury
```

`--interactive` asks for the deployer's private key at the prompt, so it never lands in shell
history. Check the two addresses before pressing enter: they can't be changed afterwards.

Then verify the source on Blockscout, so anyone can read what it does:

```bash
forge verify-contract <DEPLOYED_ADDRESS> src/BourseFeeSplitter.sol:BourseFeeSplitter \
  --rpc-url robinhood \
  --verifier blockscout \
  --verifier-url https://robinhoodchain.blockscout.com/api/ \
  --constructor-args $(cast abi-encode "constructor(address,address)" 0x8F511Ea992E10EDEad54E1067F2c89Fd59Da9224 0x5c0fFD44632a3e0da485A954762843A0BE00760d)
```

Check it on chain before switching anything:

```bash
cast call <DEPLOYED_ADDRESS> "buybacks()(address)" --rpc-url robinhood
cast call <DEPLOYED_ADDRESS> "treasury()(address)" --rpc-url robinhood
```

### Switch over

1. Set `SPOT_FEE_ADDRESS` to the contract's address in bourse-app (staging first) and redeploy.
2. Make one small spot trade and check the fee lands in the contract and is recorded.
3. Call `split` once by hand (`cast send <DEPLOYED_ADDRESS> "split(address)" 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168 --rpc-url robinhood --interactive`)
   or from Blockscout's "Write contract" tab, and check Buybacks and Treasury received 40/60.
4. From then on the worker calls `split` once a day.
