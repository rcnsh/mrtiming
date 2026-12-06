# mrtiming

How long does it take to get from X to Y on the Singapore MRT? mrtiming answers over an HTTP API and as an MCP server, so agents can ask too.

```
Clementi -> Bugis, weekday 08:00: 24 min (21-29)
```

- Every MRT and LRT station, from LTA's official GTFS timetable
- Typical journey times with an honest range, plus the next timetabled departure
- Station-to-station or coordinate-to-coordinate, depart-at or arrive-by
- Routes around disruptions using LTA's live service alerts
- Self-hosted: bring your own free [LTA DataMall](https://datamall.lta.gov.sg/content/datamall/en/request-for-api.html) key

Status: design stage. See [docs/design.md](docs/design.md).

## License

MIT
