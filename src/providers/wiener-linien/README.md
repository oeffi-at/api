# providers/wiener-linien

`wl-client.ts` fetches the two public OGD real-time feeds (trafficInfoList,
newsList — no API key needed). `mapping.ts` translates validated feed JSON
into the canonical `RawDisruptionFeedEntry`/`RawFeedBatch` shape defined by
`modules/disruptions/provider.ts` — the "Provider-Adapter übersetzt externe
Daten in ein internes Modell" step (`docs/ARCHITECTURE.md` §1).
`fixtures/` holds real feed samples mirrored from the legacy repo's test
fixtures, used by the mapper/validator unit tests.
