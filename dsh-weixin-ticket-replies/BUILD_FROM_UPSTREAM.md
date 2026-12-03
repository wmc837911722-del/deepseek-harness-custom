# Rebuild the IM plugin from upstream

Use Python 3.12 or later, Node.js 22.19 or later, npm, and a `patch` command supporting `--batch` and `-F`. From the repository root:

```sh
build_dir=$(mktemp -d)
gh release download v1.0.0 --repo wmc837911722-del/deepseek-harness-custom \
  --dir "$build_dir" --pattern 'xmanrui-dsh-im-5.11.0+local.weixintickets.7.tgz'
python3 dsh-weixin-ticket-replies/build_from_upstream.py \
  "$build_dir/xmanrui-dsh-im-5.11.0+local.weixintickets.7.tgz" "$build_dir/dist"
```

The builder verifies the archive against the SHA-256 of the original build input or this repository's published `.7` package. It applies the source changes and rebuilds the client and host with the pinned npm dependency lock. It prints the SHA-256 and path of the `5.11.0+local.weixintickets.8` package. Install that file through Harness's local plugin installation flow. Keep generated packages and dependencies outside the repository.

An offline build can pass `--node-modules /path/to/prepared/node_modules`. The dependency directory must match `upstream-build-lock.json` for equivalent results.

The source delta is based on [xmanrui/dsh-im](https://github.com/xmanrui/dsh-im) version 5.11.0. Upstream portions are covered by its [MIT license](./LICENSE.upstream).
