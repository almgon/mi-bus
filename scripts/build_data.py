#!/usr/bin/env python3
"""
Genera los datos estáticos de Cercanías (Renfe) y Metro (CRTM) para la app.
Lo ejecuta cada noche la GitHub Action (.github/workflows/datos.yml).
Solo usa la librería estándar de Python.

Salida (carpeta data/):
  stations.json          estaciones de Cercanías y Metro de Madrid con coordenadas
  cer/<id>.json          salidas programadas de Cercanías de hoy y mañana
  metro/<id>.json        frecuencias de Metro de hoy y mañana por línea y sentido
  meta.json              fecha de generación
"""
import csv, io, json, math, os, sys, urllib.request, zipfile
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Europe/Madrid")
RENFE_URL = "https://ssl.renfe.com/ftransit/Fichero_CER_FOMENTO/fomento_transit.zip"
METRO_URL = "https://crtm.maps.arcgis.com/sharing/rest/content/items/5c7f2951962540d69ffe8f640d94c246/data"
# Caja aproximada del núcleo de Cercanías de Madrid (incluye Guadalajara, El Escorial, Aranjuez)
BBOX = (39.85, 41.10, -4.60, -2.95)  # lat_min, lat_max, lon_min, lon_max

OUT = sys.argv[1] if len(sys.argv) > 1 else "data"


def download(url, path):
    if os.path.exists(path) and os.environ.get("REUSE_DOWNLOADS"):
        return path
    print("Descargando", url, file=sys.stderr)
    req = urllib.request.Request(url, headers={"User-Agent": "mi-bus-data/1.0"})
    with urllib.request.urlopen(req, timeout=300) as r, open(path, "wb") as f:
        while True:
            b = r.read(1 << 20)
            if not b:
                break
            f.write(b)
    return path


def rows(z, name):
    """Lee un .txt del GTFS dentro del zip (acepta subcarpetas)."""
    match = [n for n in z.namelist() if n.split("/")[-1] == name]
    if not match:
        return
    with z.open(match[0]) as raw:
        text = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
        for r in csv.DictReader(text):
            yield {k.strip(): (v or "").strip() for k, v in r.items() if k}


def secs(hms):
    h, m, s = (hms.split(":") + ["0", "0"])[:3]
    return int(h) * 3600 + int(m) * 60 + int(s)


def active_services(z, day):
    """service_id activos en una fecha (calendar.txt + calendar_dates.txt)."""
    ymd = day.strftime("%Y%m%d")
    wd = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"][day.weekday()]
    act = set()
    for r in rows(z, "calendar.txt") or []:
        if r.get("start_date", "0") <= ymd <= r.get("end_date", "99999999") and r.get(wd) == "1":
            act.add(r["service_id"])
    for r in rows(z, "calendar_dates.txt") or []:
        if r.get("date") == ymd:
            if r.get("exception_type") == "1":
                act.add(r["service_id"])
            elif r.get("exception_type") == "2":
                act.discard(r["service_id"])
    return act


def midnight_epoch(day):
    # GTFS: los tiempos cuentan desde "mediodía menos 12 h", que equivale a la medianoche salvo en cambios de hora
    noon = datetime(day.year, day.month, day.day, 12, tzinfo=TZ)
    return int(noon.timestamp()) - 12 * 3600


def in_bbox(lat, lon):
    return BBOX[0] <= lat <= BBOX[1] and BBOX[2] <= lon <= BBOX[3]


def write(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))


# ---------------------------------------------------------------- Cercanías
def build_cercanias(zpath, days):
    z = zipfile.ZipFile(zpath)
    stops = {}
    for r in rows(z, "stops.txt"):
        try:
            lat, lon = float(r["stop_lat"]), float(r["stop_lon"])
        except (KeyError, ValueError):
            continue
        if in_bbox(lat, lon):
            stops[r["stop_id"]] = {"name": r.get("stop_name", ""), "lat": lat, "lon": lon}

    routes = {}
    for r in rows(z, "routes.txt"):
        routes[r["route_id"]] = {"line": r.get("route_short_name") or r.get("route_long_name", ""),
                                 "color": r.get("route_color", "")}

    svc = {d: active_services(z, d) for d in days}
    trips = {}  # trip_id -> (route_id, headsign, [days])
    for r in rows(z, "trips.txt"):
        on = [d for d in days if r["service_id"] in svc[d]]
        if on:
            trips[r["trip_id"]] = (r["route_id"], r.get("trip_headsign", ""), on)

    # una pasada por stop_times: salidas en Madrid y última parada de cada viaje
    last = {}   # trip_id -> (seq, stop_id)
    deps = {}   # stop_id -> [(trip_id, secs)]
    madrid_trips = set()
    for r in rows(z, "stop_times.txt"):
        t = r["trip_id"]
        if t not in trips:
            continue
        seq = int(r.get("stop_sequence") or 0)
        if t not in last or seq > last[t][0]:
            last[t] = (seq, r["stop_id"])
        sid = r["stop_id"]
        if sid in stops:
            tm = r.get("departure_time") or r.get("arrival_time")
            if tm:
                deps.setdefault(sid, []).append((t, secs(tm), seq))
                madrid_trips.add(t)

    stop_names_all = {r["stop_id"]: r.get("stop_name", "") for r in rows(z, "stops.txt")}
    stations, files = [], {}
    for sid, lst in deps.items():
        out, lines = [], set()
        for t, s, seq in lst:
            route_id, head, on = trips[t]
            if last[t][1] == sid:   # no mostrar llegadas a la estación final
                continue
            info = routes.get(route_id, {"line": "", "color": ""})
            dest = head or stop_names_all.get(last[t][1], "")
            lines.add(info["line"])
            for d in on:
                out.append({"t": midnight_epoch(d) + s, "trip": t, "line": info["line"], "dest": dest})
        if not out:
            continue
        out.sort(key=lambda x: x["t"])
        files[sid] = out
        st = stops[sid]
        stations.append({"id": sid, "type": "cer", "name": st["name"], "lat": round(st["lat"], 6),
                         "lon": round(st["lon"], 6), "lines": sorted(l for l in lines if l)})
    return stations, files


# ---------------------------------------------------------------- Metro
def build_metro(zpath, days):
    z = zipfile.ZipFile(zpath)
    stop_rows = list(rows(z, "stops.txt"))
    by_id = {r["stop_id"]: r for r in stop_rows}

    def station_of(sid):
        r = by_id.get(sid, {})
        return r.get("parent_station") or sid

    routes = {r["route_id"]: {"line": r.get("route_short_name") or r.get("route_long_name", ""),
                              "color": r.get("route_color", "")} for r in rows(z, "routes.txt")}
    svc = {d: active_services(z, d) for d in days}
    trips = {}
    for r in rows(z, "trips.txt"):
        on = [d for d in days if r["service_id"] in svc[d]]
        if on:
            trips[r["trip_id"]] = (r["route_id"], r.get("trip_headsign", ""), on)

    freqs = {}
    for r in rows(z, "frequencies.txt") or []:
        if r["trip_id"] in trips:
            freqs.setdefault(r["trip_id"], []).append((secs(r["start_time"]), secs(r["end_time"]), int(r["headway_secs"])))

    # offset de cada parada respecto a la salida del viaje
    times = {}  # trip -> [(seq, stop, secs)]
    for r in rows(z, "stop_times.txt"):
        t = r["trip_id"]
        if t in trips:
            tm = r.get("departure_time") or r.get("arrival_time")
            if tm:
                times.setdefault(t, []).append((int(r.get("stop_sequence") or 0), r["stop_id"], secs(tm)))

    per_station = {}  # station -> {(line, dest, day): [[from,to,headway]]}
    lines_at = {}
    for t, lst in times.items():
        lst.sort()
        route_id, head, on = trips[t]
        info = routes.get(route_id, {"line": "", "color": ""})
        first = lst[0][2]
        dest = head or by_id.get(station_of(lst[-1][1]), {}).get("stop_name", "")
        windows = freqs.get(t)
        for seq, sid, s in lst[:-1]:
            st = station_of(sid)
            off = s - first
            lines_at.setdefault(st, {})[info["line"]] = info["color"]
            for d in on:
                key = (info["line"], dest, d.strftime("%Y%m%d"), info["color"])
                w = per_station.setdefault(st, {}).setdefault(key, [])
                if windows:
                    w.extend([a + off, b + off, h] for a, b, h in windows)
                else:
                    w.append([s, s, 0])   # salida suelta (sin frecuencias)

    stations, files = [], {}
    for st, groups in per_station.items():
        r = by_id.get(st)
        if not r:
            continue
        try:
            lat, lon = float(r["stop_lat"]), float(r["stop_lon"])
        except (KeyError, ValueError):
            continue
        out = []
        for (line, dest, ymd, color), w in groups.items():
            w.sort()
            # si no hay frecuencias, convertir salidas sueltas en intervalos medios por hora
            if all(h == 0 for _, _, h in w):
                ts = sorted(a for a, _, _ in w)
                merged = []
                for i in range(1, len(ts)):
                    gap = ts[i] - ts[i - 1]
                    if 0 < gap <= 3600:
                        merged.append([ts[i - 1], ts[i], gap])
                w = merged
            out.append({"line": line, "color": color, "dest": dest, "date": ymd,
                        "midnight": midnight_epoch(datetime.strptime(ymd, "%Y%m%d")), "w": w})
        files[st] = out
        stations.append({"id": st, "type": "metro", "name": r.get("stop_name", ""), "lat": round(lat, 6),
                         "lon": round(lon, 6), "lines": sorted(lines_at.get(st, {}).keys(),
                                                               key=lambda x: (len(x), x)),
                         "colors": lines_at.get(st, {})})
    return stations, files


def main():
    today = datetime.now(TZ).date()
    days = [datetime(today.year, today.month, today.day) + timedelta(days=i) for i in (0, 1)]
    tmp = os.environ.get("TMPDIR", "/tmp")
    stations = []
    ok = []
    for name, url, fn, sub in (("Cercanías", RENFE_URL, build_cercanias, "cer"),
                               ("Metro", METRO_URL, build_metro, "metro")):
        try:
            path = download(url, os.path.join(tmp, sub + ".zip"))
            st, files = fn(path, days)
            folder = os.path.join(OUT, sub)
            os.makedirs(folder, exist_ok=True)
            for f in os.listdir(folder):
                os.remove(os.path.join(folder, f))
            for sid, data in files.items():
                write(os.path.join(folder, sid.replace("/", "_") + ".json"), data)
            stations += st
            ok.append(name)
            print(f"{name}: {len(st)} estaciones", file=sys.stderr)
        except Exception as e:  # si una fuente falla, se mantiene la del día anterior
            print(f"AVISO {name}: {e}", file=sys.stderr)
            prev = os.path.join(OUT, "stations.json")
            if os.path.exists(prev):
                stations += [s for s in json.load(open(prev, encoding="utf-8")) if s["type"] == sub]
    if not stations:
        sys.exit("No se generaron datos")
    write(os.path.join(OUT, "stations.json"), stations)
    write(os.path.join(OUT, "meta.json"), {"generated": datetime.now(timezone.utc).isoformat(), "ok": ok})


if __name__ == "__main__":
    main()
