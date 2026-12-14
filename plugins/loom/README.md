# Loom plugin

The Taskcup archive contains the remote plugin manifest. Taskcup releases include the plugin source. To run the recorder, build the remote service yourself with `make loom-build`, then configure it with `plugins/loom/compose.yaml`.

The build downloads the Loom Record SDK from npm and incorporates it into the recorder. Its terms are in `node_modules/@loomhq/record-sdk/license.md` under this directory after installation. Review those terms before building or hosting the recorder. Redistribution rights for the resulting recorder bundle have not been established, so Taskcup publishes the source and manifest only.
