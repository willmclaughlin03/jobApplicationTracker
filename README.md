Welcome to Track The App! You can use this tool to input and keep track of all your job application listings. Jobs are color coded based upon status and can be filtered. Good luck applying!

## Run the Gate 1 build-tool tests locally

After installing the current dependencies with `npm ci`, run these commands from the repository root.

```sh
node scripts/prepare-gate1-test-lock.cjs
npx --no-install jest --config jest.gate1-build-tools.config.cjs --ci --runInBand --no-cache
```

The historical static tests need the original lockfile from commit `8c68fd9e`.
The helper verifies or creates `.tmp/worktrees/gate1-main-8c68fd9e-compiled/package-lock.json`.
It refuses to overwrite an existing file. Use the fixture only as test data. Never install from it.

If a shallow clone lacks that commit, fetch it with
`git fetch --no-tags origin 8c68fd9e58f717ff766f39fe4c90325fc113e722` and rerun the helper.
