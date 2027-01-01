"""AG1a wire adapter for the C1 matcher. Integrity is not provenance."""
from reconcile import canonical, digest

# PR #90 wire format. JavaScript canonicalStringify uses JSON.stringify for
# primitive values, including numbers. Use the same runtime semantics for
# hashes, without evaluating any data as code.
def wire_digests(values):
    import json
    import subprocess
    script = r"""
const fs = require('fs');
function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}
const crypto = require('crypto');
const values = JSON.parse(fs.readFileSync(0,'utf8'));
process.stdout.write(JSON.stringify(values.map(v => crypto.createHash('sha256').update(canonical(v)).digest('hex'))));
"""
    raw = json.dumps(values, ensure_ascii=True, allow_nan=False, separators=(",", ":"))
    out = subprocess.run(["node", "-e", script], input=raw, text=True, capture_output=True,
                         check=True, timeout=30).stdout
    return json.loads(out)

def wire_digest(value):
    return wire_digests([value])[0]

WIRE_FIELDS = {"version", "scope", "beers", "breweries", "styles", "categories",
               "batches", "candidates", "imported_candidates", "decisions", "intents",
               "pairs", "manifests", "mappings", "artwork", "artwork_policy_version", "sha256"}

WIRE_ROW_FIELDS = {
    "beers": "id name brewery_id style_id cat_id abv ibu srm upc discontinued archived_at",
    "breweries": "id name city state country archived_at",
    "styles": "id style_name cat_id archived_at",
    "categories": "id cat_name archived_at",
    "batches": "id slug source bundle_sha256 candidates_sha256 record_count status",
    "candidates": "id batch_id candidate_key name brewery_name style abv ibu barcode description source source_record_id origin_bucket review_status hold_reason dedupe_outcome matched_beer_id duplicate_of_candidate_id payload_sha256",
    "imported_candidates": "id batch_id candidate_key source source_record_id payload_sha256 matched_beer_id",
    "decisions": "id candidate_id pair_id decision from_status to_status reason created_at",
    "intents": "id candidate_id created_at valid value",
    "pairs": "id batch_id candidate_id candidate_id_b external_ref comparison method score status decided_at",
    "manifests": "id batch_id sha256 record_count status approved_sha256 imported_at",
    "mappings": "event_id manifest_id valid assignments",
}

def adapt_wire_snapshot(wire):
    """Consume the exact PR #90 response. Missing evidence stays incomplete."""
    import re
    if not isinstance(wire, dict) or set(wire) not in (WIRE_FIELDS, WIRE_FIELDS | {"identity_evidence"}):
        raise ValueError("Unexpected agent snapshot fields")
    if wire["version"] != "agent-catalog-snapshot/1":
        raise ValueError("Unsupported agent snapshot version")
    sha = wire["sha256"]
    if not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{64}", sha):
        raise ValueError("Invalid snapshot digest")
    if wire_digest({k: v for k, v in wire.items() if k != "sha256"}) != sha:
        raise ValueError("Snapshot digest mismatch")
    scope = wire["scope"]
    if (not isinstance(scope, dict) or set(scope) != {"batchIds", "artwork"}
        or not isinstance(scope["batchIds"], list) or type(scope["artwork"]) is not bool):
        raise ValueError("Invalid snapshot scope")
    ids = scope["batchIds"]
    if (len(ids) > 20 or any(type(i) is not int or not 0 < i <= 2147483647 for i in ids)
        or ids != sorted(set(ids))):
        raise ValueError("Invalid batch IDs")
    if (scope["artwork"] and (not isinstance(wire["artwork"], list) or
        wire["artwork_policy_version"] not in ("catalog-artwork-resolution/1",
                                                "catalog-artwork-resolution/2"))) or (
        not scope["artwork"] and (wire["artwork"] is not None or wire["artwork_policy_version"] is not None)):
        raise ValueError("Inconsistent artwork scope")
    if scope["artwork"] and wire["artwork_policy_version"] == "catalog-artwork-resolution/2":
        for pin in wire["artwork"]:
            if not isinstance(pin, dict) or not isinstance(pin.get("placement"), dict):
                raise ValueError("Invalid artwork placement")
            placement = pin["placement"]
            role = pin.get("role")
            allowed = {"scene": {"foreground_preference"},
                       "glassware": {"foreground_anchor", "foreground_scale"}}.get(role, set())
            if set(placement) - allowed:
                raise ValueError("Invalid artwork placement fields")
            if "foreground_preference" in placement:
                pref = placement["foreground_preference"]
                if (not isinstance(pref, dict) or set(pref) !=
                    {"anchor", "height_fraction", "inset_x_fraction", "inset_y_fraction"} or
                    pref["anchor"] not in ("bottom_left", "bottom_center", "bottom_right") or
                    any(type(pref[k]) not in (int, float) or not lo <= pref[k] <= hi
                        for k, lo, hi in (("height_fraction", .3, .8),
                                          ("inset_x_fraction", 0, .2), ("inset_y_fraction", 0, .2)))):
                    raise ValueError("Invalid scene placement")
            if "foreground_anchor" in placement and placement["foreground_anchor"] not in (
                "bottom_left", "bottom_center", "bottom_right", "center"):
                raise ValueError("Invalid glassware anchor")
            if "foreground_scale" in placement and (type(placement["foreground_scale"]) not in (int, float)
                                                    or not .7 <= placement["foreground_scale"] <= 1.3):
                raise ValueError("Invalid glassware scale")
    array_names = WIRE_FIELDS - {"version", "scope", "artwork", "artwork_policy_version", "sha256"}
    for name in array_names:
        if not isinstance(wire[name], list) or not all(isinstance(r, dict) for r in wire[name]):
            raise ValueError("Invalid section " + name)
        allowed = set(WIRE_ROW_FIELDS[name].split())
        if any(set(row) - allowed for row in wire[name]):
            raise ValueError("Unexpected fields in " + name)
    for name in ("beers", "breweries", "styles", "categories", "batches", "candidates",
                 "imported_candidates", "decisions", "intents", "pairs", "manifests"):
        values = [r.get("id") for r in wire[name]]
        if any(type(v) is not int or v < 1 for v in values) and name != "manifests":
            raise ValueError("Invalid ID in " + name)
        if len(values) != len(set(values)):
            raise ValueError("Duplicate ID in " + name)
    if {r["id"] for r in wire["batches"]} != set(ids):
        raise ValueError("Batch scope mismatch")
    if any(r.get("batch_id") not in ids for r in wire["candidates"]):
        raise ValueError("Candidate outside batch scope")
    catalog = {k: list(wire[k]) for k in ("beers", "breweries", "styles", "categories")}
    catalog.update({"aliases": [], "source_links": [], "producer_links": [],
                    "snapshot_id": sha, "pairs": []})
    identity = wire.get("identity_evidence")
    if identity is not None:
        if not isinstance(identity, dict) or set(identity) != {"producer_evidence", "reviewed_aliases", "source_mappings", "coverage"}:
            raise ValueError("Invalid identity evidence")
        allowed = {
            "producer_evidence": {"candidate_id", "source", "source_record_id", "payload_sha256", "verified", "claims", "origin_evidence"},
            "reviewed_aliases": {"name", "producer_id", "source", "evidence_ref", "reviewed"},
            "source_mappings": {"source", "source_record_id", "payload_sha256", "candidate_id", "beer_id", "provenance"},
        }
        for section, fields in allowed.items():
            rows = identity[section]
            if not isinstance(rows, list) or any(not isinstance(r, dict) or set(r) - fields for r in rows):
                raise ValueError("Invalid identity section " + section)
        producer_ids = {r["id"] for r in wire["breweries"]}
        catalog["aliases"] = [a for a in identity["reviewed_aliases"] if a.get("reviewed") is True
                              and a.get("producer_id") in producer_ids and a.get("source") and a.get("evidence_ref")]
        catalog["candidate_evidence"] = identity["producer_evidence"]
        catalog["source_links"].extend(identity["source_mappings"])
    candidates = {}
    for r in wire["imported_candidates"] + wire["candidates"]:
        prior = candidates.get(r["id"], {})
        if any(prior.get(k) is not None and r.get(k) is not None and prior[k] != r[k]
               for k in ("batch_id", "candidate_key", "source", "source_record_id", "payload_sha256")):
            raise ValueError("Conflicting candidate projections")
        candidates[r["id"]] = {**prior, **r}
    for r in wire["imported_candidates"]:
        if r.get("matched_beer_id") is not None and r.get("source") and r.get("source_record_id") is not None:
            catalog["source_links"].append({"source": r["source"], "source_record_id": r["source_record_id"],
                                            "beer_id": r["matched_beer_id"],
                                            "payload_sha256": r.get("payload_sha256")})
    invalid_mapping = False
    for event in wire["mappings"]:
        if event.get("valid") is not True:
            invalid_mapping = True
            continue
        for assignment in event.get("assignments", []):
            candidate = candidates.get(assignment.get("candidate_id"))
            if not candidate or not candidate.get("source") or candidate.get("source_record_id") is None or not assignment.get("beer_id"):
                invalid_mapping = True
                continue
            catalog["source_links"].append({"source": candidate["source"], "source_record_id": candidate["source_record_id"],
                                            "beer_id": assignment["beer_id"],
                                            "payload_sha256": candidate.get("payload_sha256")})
    # Catalog coverage and selected staging coverage have different scopes.
    # The response is complete for its requested batches, never all staging.
    identity_coverage = identity.get("coverage", {}) if identity else {}
    imported_status = identity_coverage.get("source_mappings", {})
    alias_status = identity_coverage.get("reviewed_aliases", {})
    batch_counts = {b["id"]: b.get("record_count") for b in wire["batches"]}
    observed_counts = {bid: sum(r["batch_id"] == bid for r in wire["candidates"]) for bid in ids}
    catalog["snapshot_scope"] = {
        "batch_ids": ids,
        "batch_counts_verified": {bid: type(batch_counts[bid]) is int and
                                  batch_counts[bid] == observed_counts[bid] for bid in ids},
        "batch_candidate_ids": {bid: [r["id"] for r in wire["candidates"] if r["batch_id"] == bid]
                                for bid in ids},
        "imported_candidate_ids": [r["id"] for r in wire["imported_candidates"]],
        "identity_coverage": identity_coverage,
    }
    catalog["coverage"] = {"active": True, "archived": True, "taxonomy": True,
                           "aliases": alias_status.get("status") == "complete" and
                               alias_status.get("scope") == "reviewed_registry",
                           "source_links": False,
                           "imported_mappings": not invalid_mapping and
                               imported_status.get("status") == "complete" and
                               imported_status.get("scope") == "imported_history_only",
                           "staging_and_pairs_complete": False}
    def key(cid):
        c = candidates.get(cid)
        return f'{c["batch_id"]}:{c["candidate_key"]}' if c and c.get("candidate_key") else None
    pool = []
    for r in candidates.values():
        k = key(r["id"])
        if not k:
            raise ValueError("Missing candidate key")
        pool.append({**r, "candidate_key": k})
    from reconcile import canonical, digest
    catalog["snapshot_scope"]["pool_row_sha256"] = {p["id"]: digest(canonical(p)) for p in pool}
    for pair in wire["pairs"]:
        left, right = key(pair.get("candidate_id")), key(pair.get("candidate_id_b"))
        catalog["pairs"].append({"left_key": left, "right_key": right,
                                 "candidate_id": pair.get("candidate_id"),
                                 "candidate_id_b": pair.get("candidate_id_b"),
                                 "external_ref": pair.get("external_ref"), "status": pair.get("status")})
    return catalog, pool
