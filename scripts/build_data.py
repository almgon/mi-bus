#!/usr/bin/env python3
"""
Genera los datos estáticos de Cercanías (Renfe) y Metro (CRTM) para la app.
Lo ejecuta cada noche la GitHub Action (.github/workflows/datos.yml).
Solo usa la librería estándar de Python.

Salida (carpeta data/):
  stations.json          estaciones de Cercanías y Metro de Madrid con coordenadas
  cer/<id>.json          salidas programadas de Cercanías de hoy y mañana
  metro/<id>.json        frecuencias de Metro de hoy y mañana por línea y sentido
  routes.json            recorridos de todas las líneas (EMT, Metro, Cercanías) para «Ir a…»
  meta.json              fecha de generación
"""
import csv, io, json, math, os, sys, urllib.request, zipfile
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Europe/Madrid")
RENFE_URL = "https://ssl.renfe.com/ftransit/Fichero_CER_FOMENTO/fomento_transit.zip"
METRO_URL = "https://crtm.maps.arcgis.com/sharing/rest/content/items/5c7f2951962540d69ffe8f640d94c246/data"
EMT_URLS = ["https://servicios.emtmadrid.es:8443/gtfs/transitemt.zip",                                   # GTFS oficial EMT
            "https://www.arcgis.com/sharing/rest/content/items/357e63c2904f43aeb5d8a267a64346d8/data"]   # CRTM, autobús urbano Madrid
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


def simplify(points, tol_m):
    """Douglas-Peucker: quita puntos que no cambian la forma más de tol_m metros."""
    if len(points) < 3:
        return [[round(a, 5), round(b, 5)] for a, b in points]
    k = math.cos(math.radians(points[0][0]))
    xy = [(lo * 111320 * k, la * 110540) for la, lo in points]
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        a, b = stack.pop()
        (x1, y1), (x2, y2) = xy[a], xy[b]
        dx, dy = x2 - x1, y2 - y1
        L = math.hypot(dx, dy) or 1e-9
        far, idx = 0, -1
        for i in range(a + 1, b):
            d = abs(dy * (xy[i][0] - x1) - dx * (xy[i][1] - y1)) / L
            if d > far:
                far, idx = d, i
        if far > tol_m:
            keep[idx] = True
            stack += [(a, idx), (idx, b)]
    return [[round(points[i][0], 5), round(points[i][1], 5)] for i in range(len(points)) if keep[i]]


# ---------------------------------------------------------------- Recorridos (para «Ir a…»)
def emt_code(r):
    """Número de parada EMT (el que usa la API): stop_code o los dígitos finales del stop_id."""
    import re
    code = r.get("stop_code", "")
    if code.isdigit():
        return str(int(code))
    m = re.search(r"(\d+)$", r["stop_id"])
    return str(int(m.group(1))) if m else r["stop_id"]


def build_patterns(zpath, kind, days, keep_stop=None, with_shapes=False):
    """
    Devuelve (stops, patterns):
      stops    {clave: [nombre, lat, lon]}
      patterns [{k, l, c, d, s:[claves], t:[segundos desde la 1ª parada], h:frecuencia_s}]
    Una línea puede tener varios recorridos (variantes); se guardan los más habituales.
    """
    z = zipfile.ZipFile(zpath)
    srows = {r["stop_id"]: r for r in rows(z, "stops.txt")}

    def key(sid):
        r = srows.get(sid, {})
        if kind == "metro":
            return "metro:" + (r.get("parent_station") or sid)
        if kind == "emt":
            return "emt:" + emt_code(r) if r else None
        return "cer:" + sid

    stops = {}

    def add_stop(sid):
        k = key(sid)
        if not k or k in stops:
            return k
        r = srows.get(sid, {})
        if kind == "metro" and r.get("parent_station") in srows:
            r = srows[r["parent_station"]]
        try:
            lat, lon = float(r["stop_lat"]), float(r["stop_lon"])
        except (KeyError, ValueError):
            return None
        if keep_stop and not keep_stop(lat, lon):
            return None
        stops[k] = [r.get("stop_name", ""), round(lat, 6), round(lon, 6)]
        return k

    routes = {r["route_id"]: (r.get("route_short_name") or r.get("route_long_name", ""), r.get("route_color", ""))
              for r in rows(z, "routes.txt")}
    day = days[0]
    svc = active_services(z, day)
    trips, shape_of = {}, {}
    for r in rows(z, "trips.txt"):
        if r["service_id"] in svc:
            trips[r["trip_id"]] = (r["route_id"], r.get("direction_id", ""), r.get("trip_headsign", ""))
            shape_of[r["trip_id"]] = r.get("shape_id", "")
    if not trips:  # si el calendario no cubre hoy, usar todos los viajes
        for r in rows(z, "trips.txt"):
            trips[r["trip_id"]] = (r["route_id"], r.get("direction_id", ""), r.get("trip_headsign", ""))
            shape_of[r["trip_id"]] = r.get("shape_id", "")

    freq_mid = {}
    for r in rows(z, "frequencies.txt") or []:
        if r["trip_id"] in trips and secs(r["start_time"]) <= 12 * 3600 < secs(r["end_time"]):
            freq_mid[r["trip_id"]] = int(r["headway_secs"])

    seqs = {}
    for r in rows(z, "stop_times.txt"):
        t = r["trip_id"]
        if t in trips:
            tm = r.get("departure_time") or r.get("arrival_time")
            if tm:
                seqs.setdefault(t, []).append((int(r.get("stop_sequence") or 0), r["stop_id"], secs(tm)))

    variants = {}   # (route, dir) -> {tuple(keys): [count, times, dest, start_times]}
    starts = {}     # (route, dir) -> [salidas], para estimar la frecuencia
    for t, lst in seqs.items():
        lst.sort()
        route_id, direction, head = trips[t]
        ks, ts = [], []
        for _, sid, s in lst:
            k = add_stop(sid)
            if k and (not ks or ks[-1] != k):
                ks.append(k)
                ts.append(s)
        if len(ks) < 2:
            continue
        rd = (route_id, direction or head)
        last_name = srows.get(lst[-1][1], {}).get("stop_name", "")
        if kind == "metro":
            pr = srows.get(lst[-1][1], {}).get("parent_station")
            last_name = srows.get(pr, {}).get("stop_name", last_name) if pr else last_name
        v = variants.setdefault(rd, {}).setdefault(tuple(ks), [0, None, head or last_name, t])
        v[0] += 1
        if v[1] is None or abs(ts[0] - 12 * 3600) < abs(v[1][0] - 12 * 3600):   # viaje de referencia: cerca del mediodía
            v[1] = ts
            v[3] = t
        starts.setdefault(rd, []).append((lst[0][2], t))

    patterns = []
    want_shapes = {}  # shape_id -> nombre de archivo
    for rd, vs in variants.items():
        line, color = routes.get(rd[0], ("", ""))
        # frecuencia: frequencies.txt al mediodía, o nº de salidas entre 7 y 21 h
        hs = [freq_mid[t] for _, t in starts[rd] if t in freq_mid]
        if hs:
            h = min(hs)
        else:
            n = sum(1 for s, _ in starts[rd] if 7 * 3600 <= s <= 21 * 3600)
            h = int(14 * 3600 / n) if n else 3600
        top = sorted(vs.items(), key=lambda kv: -kv[1][0])
        best = top[0][1][0]
        for ks, (count, ts, dest, ref_trip) in top[:4]:
            if count < max(1, best * 0.1):
                continue
            pt = {"k": kind, "l": line, "c": color, "d": dest, "s": list(ks),
                  "t": [x - ts[0] for x in ts], "h": max(60, h)}
            sh = shape_of.get(ref_trip)
            if with_shapes and sh:
                if sh not in want_shapes:
                    safe = "".join(ch if ch.isalnum() else "_" for ch in f"{line}_{len(want_shapes)}")
                    want_shapes[sh] = safe
                pt["sh"] = want_shapes[sh]
            patterns.append(pt)

    shapes = {}
    if with_shapes and want_shapes:
        pts = {}
        for r in rows(z, "shapes.txt") or []:
            sid = r.get("shape_id")
            if sid in want_shapes:
                try:
                    pts.setdefault(sid, []).append((int(float(r["shape_pt_sequence"])), float(r["shape_pt_lat"]), float(r["shape_pt_lon"])))
                except (KeyError, ValueError):
                    pass
        for sid, lst in pts.items():
            lst.sort()
            shapes[want_shapes[sid]] = simplify([(la, lo) for _, la, lo in lst], 6)
        for pt in patterns:  # recorridos sin trazado: se dibujarán uniendo paradas
            if pt.get("sh") and pt["sh"] not in shapes:
                del pt["sh"]
    return stops, patterns, shapes


def main():
    today = datetime.now(TZ).date()
    days = [datetime(today.year, today.month, today.day) + timedelta(days=i) for i in (0, 1)]
    tmp = os.environ.get("TMPDIR", "/tmp")
    stations, ok = [], []
    all_stops, all_patterns = {}, []
    prev_routes = {}
    try:
        prev_routes = json.load(open(os.path.join(OUT, "routes.json"), encoding="utf-8"))
    except Exception:
        pass

    def keep_previous(kind):
        """Si una fuente falla, conserva lo que había del día anterior."""
        prev_keys = [x[0] for x in prev_routes.get("stops", [])]
        for k, name, lat, lon in prev_routes.get("stops", []):
            if k.startswith(kind + ":"):
                all_stops.setdefault(k, [name, lat, lon])
        for pt in prev_routes.get("patterns", []):
            if pt["k"] == kind:
                all_patterns.append({**pt, "s": [prev_keys[i] for i in pt["s"]]})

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
            ps, pp, _ = build_patterns(path, sub, days, in_bbox if sub == "cer" else None)
            all_stops.update(ps)
            all_patterns += pp
            print(f"{name}: {len(pp)} recorridos", file=sys.stderr)
        except Exception as e:
            print(f"AVISO {name}: {e}", file=sys.stderr)
            prev = os.path.join(OUT, "stations.json")
            if os.path.exists(prev):
                stations += [s for s in json.load(open(prev, encoding="utf-8")) if s["type"] == sub]
            keep_previous(sub)

    # Recorridos de la EMT (solo para «Ir a…»; los tiempos de espera siguen viniendo de la API en tiempo real)
    emt_done = False
    for url in EMT_URLS:
        try:
            path = download(url, os.path.join(tmp, "emt.zip"))
            ps, pp, shapes = build_patterns(path, "emt", days, with_shapes=True)
            if not pp:
                raise ValueError("sin recorridos")
            folder = os.path.join(OUT, "shapes", "emt")
            os.makedirs(folder, exist_ok=True)
            for f in os.listdir(folder):
                os.remove(os.path.join(folder, f))
            for name_, coords_ in shapes.items():
                write(os.path.join(folder, name_ + ".json"), coords_)
            print(f"EMT: {len(shapes)} trazados", file=sys.stderr)
            all_stops.update(ps)
            all_patterns += pp
            ok.append("EMT")
            emt_done = True
            print(f"EMT: {len(pp)} recorridos ({url})", file=sys.stderr)
            break
        except Exception as e:
            print(f"AVISO EMT ({url}): {e}", file=sys.stderr)
            try:
                os.remove(os.path.join(tmp, "emt.zip"))
            except OSError:
                pass
    if not emt_done:
        keep_previous("emt")

    if not stations:
        sys.exit("No se generaron datos")
    write(os.path.join(OUT, "stations.json"), stations)
    # formato compacto: paradas por índice
    keys = sorted(all_stops)
    idx = {k: i for i, k in enumerate(keys)}
    write(os.path.join(OUT, "routes.json"), {
        "stops": [[k] + all_stops[k] for k in keys],
        "patterns": [{**pt, "s": [idx[k] for k in pt["s"]]} for pt in all_patterns if all(k in idx for k in pt["s"])]})
    write(os.path.join(OUT, "meta.json"), {"generated": datetime.now(timezone.utc).isoformat(), "ok": ok})


if __name__ == "__main__":
    main()
