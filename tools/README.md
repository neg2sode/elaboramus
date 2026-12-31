# Local test server

From the repo folder:

```sh
tools/server start    # start, and print the addresses
tools/server stop     # stop
tools/server          # is it running?
```

- **This Mac:** <http://localhost:8000>
- **iPad (same Wi-Fi):** the `https://….local:8443` address that `start` prints. Use https for the Pencil: over plain http, quick circles turn into polygons.

It keeps running after Terminal is closed, until you stop it or restart the Mac. After a code change, just reload the board.

For drawing measurements, put `?debug` before the `#` in the address (`…:8443/?debug#/page/…`), or `?debug&predict=own` to draw with our own prediction.
