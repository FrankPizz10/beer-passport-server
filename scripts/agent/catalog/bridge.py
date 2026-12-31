"""Private stdin/stdout adapter for the local CLI. Never emit input or exceptions."""
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from reconcile import barcode_key, gtin, reconcile
from snapshot_adapter import adapt_wire_snapshot


def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError()
        result[key] = value
    return result


def parse(raw):
    return json.loads(raw, object_pairs_hook=unique,
                      parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))


def exact(obj, fields):
    if not isinstance(obj, dict) or set(obj) != set(fields.split()):
        raise ValueError()


def positive(value):
    return type(value) is int and 0 < value <= 2147483647


def validate_catalog(wire):
    required = {
        "beers": ("id", "name", "brewery_id", "style_id", "cat_id", "archived_at"),
        "breweries": ("id", "name", "archived_at"),
        "styles": ("id", "style_name", "cat_id", "archived_at"),
        "categories": ("id", "cat_name", "archived_at"),
    }
    for table, fields in required.items():
        for row in wire[table]:
            if any(field not in row for field in fields) or not positive(row["id"]):
                raise ValueError()
            name = row.get("name", row.get("style_name", row.get("cat_name")))
            if not isinstance(name, str):
                raise ValueError()
    for table, field, parent in (("beers", "brewery_id", "breweries"),
                                 ("beers", "style_id", "styles"),
                                 ("beers", "cat_id", "categories"),
                                 ("styles", "cat_id", "categories")):
        ids = {r["id"] for r in wire[parent]}
        if any(r[field] is not None and (not positive(r[field]) or r[field] not in ids)
               for r in wire[table]):
            raise ValueError()


def validate_artwork(wire):
    if not wire["scope"]["artwork"]:
        return
    if wire["artwork_policy_version"] != "catalog-artwork-resolution/2":
        raise ValueError()
    for pin in wire["artwork"]:
        exact(pin, "id role beer_id brewery_id style_id category_id global_slot asset_id version_id status placement version")
        exact(pin["version"], "number status asset_status variants")
        for variant in pin["version"]["variants"]:
            exact(variant, "id variant alpha_channel has_usable_derivative")
    # The Server verifier checks target, status, variant and placement structure.
    # It runs for every artwork-enabled snapshot in the CLI.


def main(request):
    wire = parse(request["snapshot_text"])
    if not isinstance(wire, dict) or wire.get("version") != "agent-catalog-snapshot/1":
        return {"error": "unsupported_snapshot"}
    try:
        catalog, pool = adapt_wire_snapshot(wire)
    except ValueError as error:
        if str(error) == "Snapshot digest mismatch":
            return {"error": "snapshot_mismatch"}
        raise
    validate_catalog(wire)
    validate_artwork(wire)
    if request["operation"] != "match":
        return {"gtins": {str(b["id"]): gtin(b.get("upc")) for b in wire["beers"]}}

    selector = parse(request["candidate_text"])
    exact(selector, "batch_id candidate_key source source_record_id payload_sha256")
    if (not positive(selector["batch_id"]) or
        any(not isinstance(selector[k], str) or not 0 < len(selector[k]) <= 256
            for k in ("candidate_key", "source", "source_record_id")) or
        not isinstance(selector["payload_sha256"], str) or
        not re.fullmatch(r"[a-f0-9]{64}", selector["payload_sha256"])):
        return {"error": "invalid_request"}
    batch_ids = request["batch_ids"]
    if selector["batch_id"] not in batch_ids:
        return {"error": "invalid_request"}
    key = f'{selector["batch_id"]}:{selector["candidate_key"]}'
    matches = [p for p in pool if p.get("batch_id") == selector["batch_id"]
               and p.get("candidate_key") == key and
               all(p.get(k) == selector[k] for k in ("source", "source_record_id", "payload_sha256"))]
    if len(matches) != 1:
        return {"error": "not_found"}
    scope = {"kind": "selected_batches", "batch_ids": batch_ids, "snapshot_id": wire["sha256"]}
    result = reconcile(catalog, matches, pool, scope)["results"][0]
    # Project only IDs, booleans and matcher-owned reason codes. Never pass
    # source keys, candidate text, evidence payloads or arbitrary strings out.
    ids = {p["candidate_key"]: p["id"] for p in pool}
    numeric_ids = lambda values: sorted(int(v) for v in values if str(v).isdigit() and positive(int(v)))
    output = {
        "candidate_id": matches[0]["id"], "payload_sha256": selector["payload_sha256"],
        "action": result["action"], "exhaustive": result["exhaustive"],
        "brewery_ids": numeric_ids(result["producer_ids"]),
        "style_ids": numeric_ids(result["style_ids"]),
        "possible_beer_ids": numeric_ids(m["beer_id"] for m in result["matches"]),
        "evidence": [{"beer_id": int(m["beer_id"]), "reasons": m["evidence"],
                      "active": m["active"]} for m in result["matches"]
                     if str(m["beer_id"]).isdigit() and positive(int(m["beer_id"]))],
        "rival_candidate_ids": sorted({ids[r["candidate_key"]] for r in result.get("staged_rivals", [])
                                       if r.get("candidate_key") in ids}),
        "reasons": result["reasons"],
        "coverage": {k: v for k, v in result["coverage"].items() if k != "scope"},
        "scope": scope, "rules_version": "c1-3",
    }
    return {"result": output}


try:
    response = main(parse(sys.stdin.read()))
except Exception:
    response = {"error": "incomplete_snapshot"}
sys.stdout.write(json.dumps(response, ensure_ascii=True, allow_nan=False, separators=(",", ":")))
