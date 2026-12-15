#!/usr/bin/env python3
"""Throwaway spike: Datumleaf parts as MemNet sessions. Usage: spike.py <cmd> ...
Needs memnet on PATH and MEMNET_* env (see env.sh). Reads data/ and the audit log from a checkout."""
import base64, json, os, re, subprocess, sys, time
ROOT = os.environ.get("DL_ROOT", ".")   # a datumleaf checkout
REG = os.environ.get("DL_SPIKE_DIR", "/tmp/dl-spike") + "/registry.json"   # part_id -> session id (service-side, rebuildable)
PART_MAP = ["SCHEMA PART ; fields=part_id mfr family category coverage",
 "SCHEMA REC ; fields=spec_id version state disputed param_id grade typ_si min_si max_si unit_si sha256 pdf_page rec_b64",
 "SCHEMA EVT ; fields=seq type ts key_id hash prev_hash ev_b64",
 "SCHEMA HEAD ; fields=part_id n_events last_seq last_hash"]
CAT_MAP = ["SCHEMA PART ; fields=part_id mfr family category coverage sid",
 "SCHEMA SRC ; fields=document_id sha256 revision page_count",
 "SCHEMA HEAD ; fields=n_events last_seq last_hash"]

def mn(args, stdin=None):
    t = time.time()
    p = subprocess.run(["memnet"] + args, input=stdin, capture_output=True, text=True)
    return p.returncode, p.stdout, p.stderr, time.time() - t

def q(s):
    return "'" + str(s).replace("\\", "\\\\").replace("'", "\\'") + "'"
def b64(o):
    return base64.b64encode(json.dumps(o, sort_keys=True, separators=(",", ":")).encode()).decode()
def num(x):
    from decimal import Decimal
    return "null" if x is None else format(Decimal(repr(x)), "f")

def open_session(lines, ttl=60):
    mf = os.environ.get("DL_SPIKE_DIR", "/tmp/dl-spike") + "/map-%d.txt" % os.getpid()
    open(mf, "w").write("\n".join(lines) + "\n")
    rc, o, e, dt = mn(["session", "open", "--map-file", mf, "--ttl", str(ttl)])
    m = re.search(r"MEMNET_SESSION=(mn_\w+)", e)
    assert m, (o, e)
    return m.group(1)

def mutate(sid, lines):
    extra = ["--durable"] if os.environ.get("SPIKE_DURABLE") == "1" else []
    rc, o, e, dt = mn(["mutate", "--session", sid, "--stdin"] + extra, "\n".join(lines) + "\n")
    return rc, o, e, dt

def audit():
    return [json.loads(l) for l in open(ROOT + "/data/history/audit.jsonl")]

def part_events(pid, evs):
    out = []
    for ev in evs:
        p = ev["payload"]
        sp = p.get("spec_id") or (p.get("target") or {}).get("spec_id") or ""
        if sp.startswith(pid + "/") or p.get("part_id") == pid:
            out.append(ev)
    return out

def val(r, k):
    v = (r["values"].get(k) or {})
    return v.get("si_value")

def build_part(pf):
    d = json.load(open(pf)); part = d["part"]; pid = part["id"]
    evs = part_events(pid, audit())
    n1 = ["CREATE (:PART {part_id:%s,mfr:%s,family:%s,category:%s,coverage:%s})" % (q(pid), q(part["manufacturer_slug"]), q(part["family"]), q(part["category"]), q(part["coverage"]))]
    n2 = []
    for r in d["records"]:
        v = r["values"]; unit = (v.get("typ") or v.get("min") or v.get("max") or {}).get("si_unit")
        n1.append("CREATE (:REC {spec_id:%s,version:%d,state:%s,disputed:'no',param_id:%s,grade:%s,typ_si:%s,min_si:%s,max_si:%s,unit_si:%s,sha256:%s,pdf_page:%d,rec_b64:%s})" % (
            q(r["spec_id"]), r["version"], q(r["state"]), q(r["parameter"]["id"]), q(r.get("grade") or "all"),
            num(val(r, "typ")), num(val(r, "min")), num(val(r, "max")), q(unit or ""), q(r["citation"]["sha256"]), r["citation"]["pdf_page"], q(b64(r))))
        n2.append("MATCH (r:REC {spec_id:%s}), (p:PART {part_id:%s}) CREATE (r)-[:member_of]->(p)" % (q(r["spec_id"]), q(pid)))
    for ev in evs:
        n1.append("CREATE (:EVT {seq:%d,type:%s,ts:%s,key_id:%s,hash:%s,prev_hash:%s,ev_b64:%s})" % (
            ev["seq"], q(ev["type"]), q(ev["ts"]), q(ev.get("key_id") or ""), q(ev["hash"]), q(ev["prev_hash"]), q(b64(ev))))
        sp = ev["payload"].get("spec_id")
        if sp:
            n2.append("MATCH (e:EVT {seq:%d}), (r:REC {spec_id:%s}) CREATE (e)-[:documents]->(r)" % (ev["seq"], q(sp)))
    last = evs[-1] if evs else {"seq": 0, "hash": ""}
    n1.append("CREATE (:HEAD {part_id:%s,n_events:%d,last_seq:%d,last_hash:%s})" % (q(pid), len(evs), last["seq"], q(last["hash"])))
    return pid, d, evs, n1, n2

def limits(sid):
    rc, o, e, dt = mn(["session", "limits", "--session", sid])
    return o + e

def rows_of(sid):
    m = re.search(r"@STAT: rows\|(\d+)", limits(sid)); return int(m.group(1)) if m else None

def load_all(ttl=60):
    reg = {}; rep = []; t0 = time.time()
    files = sorted(os.path.join(ROOT, "data/parts/ti", f) for f in os.listdir(ROOT + "/data/parts/ti") if f.endswith(".json"))
    for pf in files:
        t = time.time(); pid, d, evs, n1, n2 = build_part(pf)
        sid = open_session(PART_MAP, ttl)
        r1 = mutate(sid, n1); r2 = mutate(sid, n2)
        ok = (r1[0], r2[0]); reg[pid] = sid
        rep.append((pid, len(d["records"]), len(evs), len(n1) + len(n2), time.time() - t, ok, r1[2][-80:], r2[2][-80:]))
    json.dump(reg, open(REG, "w"))
    return rep, time.time() - t0

if __name__ == "__main__":
    c = sys.argv[1]
    if c == "load":
        ttl = int(sys.argv[2]) if len(sys.argv) > 2 else 60
        rep, tot = load_all(ttl)
        for r in rep: print("%-14s recs=%3d evts=%3d lines=%4d  %.2fs  rc=%s  %s %s" % r)
        print("TOTAL load %.2fs for %d sessions" % (tot, len(rep)))
    elif c == "rows":
        reg = json.load(open(REG))
        for pid, sid in reg.items(): print(pid, sid, " ".join(limits(sid).split())[:230])
    elif c == "list":
        rc, o, e, dt = mn(["session", "list"]); print(o, e)

# ---- spike additions ----
def head(sid):
    rc, o, e, dt = mn(["query", "find", "--session", sid, "--kind", "HEAD", "--limit", "2"])
    m = re.search(r"last_seq: (\d+)", o + e); n = re.search(r"n_events: (\d+)", o + e)
    return (int(m.group(1)) if m else None, int(n.group(1)) if n else None)

def write_event(sid, pid, expect, new, tag="spike"):
    """One service write: new EVT node + CAS on HEAD in ONE batch, then the edge in a second batch."""
    lines = ["CREATE (:EVT {seq:%d,type:%s,ts:'2026-12-13T00:00:00Z',key_id:'k',hash:%s,prev_hash:'p',ev_b64:'e'})" % (new, q(tag), q("h%d" % new)),
             "MATCH (h:HEAD {part_id:%s,last_seq:%d}) SET h.last_seq = %d" % (q(pid), expect, new)]
    return mutate(sid, lines)

if __name__ == "__main__" and sys.argv[1] == "cas":
    reg = json.load(open(REG)); pid = "ti.ref50"; sid = reg[pid]
    h0 = head(sid); r0 = rows_of(sid); print("start head", h0, "rows", r0)
    rc, o, e, dt = write_event(sid, pid, 999999, 1000000)          # stale expected value
    print("stale CAS rc=%d  %s | rows %s (was %s) head %s" % (rc, e.strip().splitlines()[-1][:90] if e.strip() else o[:80], rows_of(sid), r0, head(sid)))
    rc, o, e, dt = write_event(sid, pid, h0[0], h0[0] + 1000)       # correct expected value
    print("good CAS rc=%d  rows %s head %s" % (rc, rows_of(sid), head(sid)))
    # two concurrent writers, same expected value
    import threading
    cur = head(sid)[0]; res = []
    def w(n): res.append((n, write_event(sid, pid, cur, cur + 1 + n)[0]))
    ts = [threading.Thread(target=w, args=(i,)) for i in (1, 2, 3)]
    [t.start() for t in ts]; [t.join() for t in ts]
    print("3 concurrent writers same expected:", sorted(res), "head", head(sid), "rows", rows_of(sid))

ACK = os.environ.get("DL_SPIKE_DIR", "/tmp/dl-spike") + "/acked.json"
def cmd_write(n):
    reg = json.load(open(REG)); acked = {}
    for pid, sid in reg.items():
        h = head(sid)[0]
        for i in range(n):
            rc, o, e, dt = write_event(sid, pid, h, h + 1)
            if rc == 0: h += 1
            else: print("write fail", pid, e[-80:]); break
        acked[pid] = {"last_seq": h, "rows": rows_of(sid)}
    json.dump(acked, open(ACK, "w")); print("acked", {k: v["last_seq"] for k, v in acked.items()})
def cmd_check():
    reg = json.load(open(REG)); acked = json.load(open(ACK)) if os.path.exists(ACK) else {}
    lost = survived = 0
    for pid, sid in reg.items():
        rc, o, e, dt = mn(["session", "limits", "--session", sid])
        if rc != 0:
            print("%-14s %s -> %s" % (pid, sid, (e or o).strip().splitlines()[0][:80])); lost += 1; continue
        r = rows_of(sid); h = head(sid)[0]; a = acked.get(pid, {})
        print("%-14s rows=%s (acked %s) last_seq=%s (acked %s) %s" % (pid, r, a.get("rows"), h, a.get("last_seq"), "OK" if h == a.get("last_seq") else "BEHIND by %s" % ((a.get("last_seq") or 0) - (h or 0))))
        survived += 1
    print("sessions survived %d, gone %d" % (survived, lost))
if __name__ == "__main__" and sys.argv[1] == "write": cmd_write(int(sys.argv[2]))
if __name__ == "__main__" and sys.argv[1] == "check": cmd_check()

def pfile(pid):
    m, f = pid.split(".", 1); return "%s/data/parts/%s/%s.json" % (ROOT, m, f)
def cmd_loadone(pid, ttl):
    t = time.time(); pid, d, evs, n1, n2 = build_part(pfile(pid))
    sid = open_session(PART_MAP, ttl); a = mutate(sid, n1); b = mutate(sid, n2)
    reg = json.load(open(REG)) if os.path.exists(REG) else {}; reg[pid] = sid; json.dump(reg, open(REG, "w"))
    print("loaded %s -> %s rc=%s,%s rows=%s head=%s %.2fs" % (pid, sid, a[0], b[0], rows_of(sid), head(sid), time.time() - t))
def cmd_probe(pid):
    sid = json.load(open(REG))[pid]; rc, o, e, dt = mn(["session", "limits", "--session", sid]); print("probe", sid, "rc", rc, (e or o).strip().splitlines()[0][:100])
def cmd_snapload(pid):
    sid = json.load(open(REG))[pid]; t = time.time()
    rc, o, e, dt = mn(["session", "load", "--session", sid]); print("session load rc", rc, (o + e).strip().splitlines()[0][:100], "%.2fs" % (time.time() - t))
    print("after load: rows", rows_of(sid), "head", head(sid), "same sid:", sid)
def cmd_rebuild(pid, tail):
    """reload-on-miss: rebuild from git data + replay a journal tail of N events (synthetic), new sid, registry updated."""
    t = time.time(); pid2, d, evs, n1, n2 = build_part(pfile(pid))
    sid = open_session(PART_MAP, 60); a = mutate(sid, n1); b = mutate(sid, n2); t1 = time.time() - t
    h = head(sid)[0]
    for i in range(tail):
        rc = write_event(sid, pid, h, h + 1)[0]; h += 1 if rc == 0 else 0
    reg = json.load(open(REG)); old = reg.get(pid); reg[pid] = sid; json.dump(reg, open(REG, "w"))
    print("REBUILD %s: git load %.2fs, +%d journal events -> total %.2fs; old sid %s -> new sid %s; rows=%s head=%s" % (pid, t1, tail, time.time() - t, old, sid, rows_of(sid), head(sid)))
if __name__ == "__main__":
    c = sys.argv[1]
    if c == "loadone": cmd_loadone(sys.argv[2], int(sys.argv[3]))
    if c == "probe": cmd_probe(sys.argv[2])
    if c == "snapload": cmd_snapload(sys.argv[2])
    if c == "rebuild": cmd_rebuild(sys.argv[2], int(sys.argv[3]))
