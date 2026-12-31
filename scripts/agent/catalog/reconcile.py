"""Offline advisory catalog reconciliation. No network or database access."""
import collections
import hashlib
import json
import re
import unicodedata
from difflib import SequenceMatcher
from itertools import combinations

VERSION = "c1-3"

def digest(data):
    return hashlib.sha256(data).hexdigest()

def canonical(obj):
    return json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()

def norm(value):
    s = unicodedata.normalize("NFKD", str(value or "")).casefold()
    s = "".join(c for c in s if not unicodedata.combining(c))
    return " ".join("".join(c if c.isalnum() else " " for c in s).split())

def strict(value):
    return " ".join(unicodedata.normalize("NFKC", str(value or "")).casefold().split())

def country_key(value):
    s = norm(value)
    return "us" if s in {"us", "usa", "u s", "united states", "united states of america"} else s

def gtin(value):
    if not isinstance(value, str):
        return None
    s = value.strip()
    if not re.fullmatch(r"[0-9]{8}|[0-9]{12}|[0-9]{13}|[0-9]{14}", s):
        return None
    if len(set(s)) == 1 or s in ("2147483647", "00000000000000"):
        return None
    check = (10 - sum(int(c) * (3 if i % 2 == 0 else 1)
                      for i, c in enumerate(reversed(s[:-1])))) % 10
    return s if check == int(s[-1]) else None

def barcode_key(value):
    code = gtin(value)
    return code.zfill(14) if code else None

def active(row):
    return not row.get("archived_at") and str(row.get("discontinued", "")).lower() not in ("true", "t", "1")

def numeric(value):
    try:
        import math
        n = float(value)
        return n if math.isfinite(n) else None
    except (TypeError, ValueError):
        return None

def qualifiers(name):
    return tuple(t for t in norm(name).split() if any(c.isdigit() for c in t)
                 or t in {"na", "non", "alcoholic", "alcohol", "free", "barrel", "aged",
                          "bourbon", "cask", "imperial", "double", "triple", "reserve",
                          "vanilla", "coffee", "chocolate", "collab", "collaboration"})

def similar(a, b):
    return bool(a and b and (a.startswith(b + " ") or b.startswith(a + " ") or
                             SequenceMatcher(None, a, b).ratio() >= .80))

class Index:
    def __init__(self, catalog):
        self.producers = {str(p["id"]): p for p in catalog["breweries"]}
        self.beers = {str(b["id"]): b for b in catalog["beers"]}
        if len(self.producers) != len(catalog["breweries"]) or len(self.beers) != len(catalog["beers"]):
            raise ValueError("Duplicate catalog IDs")
        self.names = collections.defaultdict(set)
        self.aliases = collections.defaultdict(set)
        self.scoped_aliases = collections.defaultdict(set)
        self.tentative_aliases = collections.defaultdict(set)
        self.barcodes = collections.defaultdict(set)
        self.by_producer = collections.defaultdict(set)
        self.by_name = collections.defaultdict(set)
        self.styles = collections.defaultdict(set)
        self.style_rows = {str(s["id"]): s for s in catalog.get("styles", [])}
        self.categories = {str(c["id"]): c for c in catalog.get("categories", [])}
        for style in catalog.get("styles", []):
            if active(style) and norm(style.get("style_name")):
                self.styles[norm(style["style_name"])].add(str(style["id"]))
        self.links = collections.defaultdict(set)
        self.link_revisions = collections.defaultdict(set)
        self.producer_links = collections.defaultdict(set)
        for link in catalog.get("producer_links", []):
            if link.get("reviewed") is True:
                self.producer_links[(link["source"], str(link["source_producer_id"]))].add(str(link["producer_id"]))
        for pid, p in self.producers.items():
            if norm(p.get("name")):
                self.names[norm(p["name"])].add(pid)
        for a in catalog.get("aliases", []):
            if a.get("source") and a.get("reviewed") is True and a.get("producer_id") is not None and norm(a.get("name")):
                self.scoped_aliases[(a["source"], norm(a["name"]))].add(str(a["producer_id"]))
                continue
            if a.get("reviewed") is True and a.get("producer_id") is not None and norm(a.get("name")):
                self.aliases[norm(a["name"])].add(str(a["producer_id"]))
            elif a.get("producer_id") is not None and norm(a.get("name")):
                self.tentative_aliases[norm(a["name"])].add(str(a["producer_id"]))
        for link in catalog.get("source_links", []):
            key = (link["source"], str(link["source_record_id"]))
            self.links[key].add(str(link["beer_id"]))
            if link.get("payload_sha256"):
                self.link_revisions[key].add(link["payload_sha256"])
        for bid, b in self.beers.items():
            pid = str(b.get("brewery_id"))
            self.by_producer[pid].add(bid)
            self.by_name[norm(b.get("name"))].add(bid)
            code = barcode_key(b.get("upc"))
            if code:
                self.barcodes[code].add(bid)

    def assess(self, row):
        name = norm(row.get("name"))
        producer = norm(row.get("brewery_name"))
        pids = (self.names.get(producer, set()) | self.aliases.get(producer, set())) if producer else set()
        pids = pids | self.scoped_aliases.get((row.get("source"), producer), set())
        tentative = self.tentative_aliases.get(producer, set()) if producer else set()
        pids = pids | tentative
        mapped = self.producer_links.get((row.get("source"), str(row.get("source_producer_id"))), set())
        pids = pids | mapped
        reasons = []
        if tentative:
            reasons.append("unreviewed_alias")
        if not name:
            reasons.append("empty_name")
        if not pids:
            reasons.append("producer_uncertain")
        elif len(pids) > 1:
            reasons.append("producer_homonym")
        elif next(iter(pids)) not in self.producers:
            reasons.append("missing_producer_mapping_target")
        elif not active(self.producers[next(iter(pids))]):
            reasons.append("archived_producer")
        # A name/alias alone cannot establish the producer. Require a reviewed
        # source mapping or independent location/domain corroboration.
        corroborated = set()
        for pid in pids:
            p = self.producers.get(pid, {})
            country = country_key(row.get("producer_country"))
            city = norm(row.get("producer_city"))
            domain = norm(row.get("producer_domain"))
            if country and country == country_key(p.get("country")) and (
                city and city == norm(p.get("city")) or domain and domain == norm(p.get("domain"))):
                corroborated.add(pid)
        corroborated |= mapped & set(self.producers)
        if mapped - set(self.producers):
            reasons.append("missing_producer_mapping_target")
        if pids and not corroborated:
            reasons.append("producer_uncorroborated")
        code = barcode_key(row.get("barcode"))
        if row.get("barcode") not in (None, "") and not code:
            reasons.append("invalid_barcode")
        style_ids = self.styles.get(norm(row.get("style")), set()) if row.get("style") else set()
        if row.get("style") and len(style_ids) != 1:
            reasons.append("taxonomy_uncertain")
        # Keep the stored category distinct from the style parent.
        supplied_cat = row.get("cat_id", row.get("category_id"))
        if supplied_cat is not None:
            cat = self.categories.get(str(supplied_cat))
            if not cat or not active(cat):
                reasons.append("category_uncertain")
            if len(style_ids) == 1:
                parent = self.style_rows[next(iter(style_ids))].get("cat_id")
                if parent is not None and str(parent) != str(supplied_cat):
                    reasons.append("classification_conflict")
        source_key = (row.get("source"), str(row.get("source_record_id")))
        linked = self.links.get(source_key, set()) if all(source_key) and source_key[1] != "None" else set()
        if self.link_revisions.get(source_key) and (
            not row.get("payload_sha256") or row["payload_sha256"] not in self.link_revisions[source_key]):
            reasons.append("source_revision_conflict")
        hits = collections.defaultdict(set)
        for bid in linked:
            hits[bid].add("source_link")
        if row.get("matched_beer_id") is not None:
            hits[str(row["matched_beer_id"])].add("staged_matched_id")
            reasons.append("prior_match_review")
        if row.get("review_status") in ("selected", "superseded", "rejected", "imported"):
            reasons.append("prior_decision_review")
        if row.get("pair") or row.get("cross_match") or row.get("duplicate_of_candidate_id"):
            reasons.append("existing_pair_review")
        for bid in self.barcodes.get(code, set()) if code else ():
            hits[bid].add("gtin")
        if name:
            for bid in self.by_name.get(name, set()):
                if str(self.beers[bid].get("brewery_id")) in pids:
                    hits[bid].add("producer_name")
            # Exhaustive within each resolved producer, with bounded output.
            for pid in pids:
                for bid in self.by_producer.get(pid, set()):
                    b = self.beers[bid]
                    other = norm(b.get("name"))
                    if other != name and similar(name, other):
                        hits[bid].add("similar_variant" if qualifiers(name) != qualifiers(other) else "similar_name")
        matches = []
        for bid, evidence in sorted(hits.items()):
            b = self.beers.get(bid)
            if not b:
                reasons.append("missing_link_target")
            elif not active(b):
                reasons.append("archived_match")
            if b and pids and str(b.get("brewery_id")) not in pids:
                reasons.append("producer_conflict")
            a, z = numeric(row.get("abv")), numeric(b.get("abv")) if b else None
            if b and norm(b.get("name")) == name and strict(b.get("name")) != strict(row.get("name")):
                reasons.append("lossy_name_match")
            if b and a is not None and z is not None and abs(a - z) > .5:
                reasons.append("abv_conflict")
            if b and code and barcode_key(b.get("upc")) and code != barcode_key(b.get("upc")):
                reasons.append("barcode_conflict")
            if b and row.get("style") and b.get("style") and norm(row["style"]) != norm(b["style"]):
                reasons.append("style_conflict")
            if b:
                bstyle = self.style_rows.get(str(b.get("style_id")))
                bcat = b.get("cat_id")
                parent = bstyle.get("cat_id") if bstyle else None
                if parent is not None and bcat is not None and str(parent) != str(bcat):
                    reasons.append("catalog_classification_conflict")
                if style_ids and b.get("style_id") is not None and str(b["style_id"]) not in style_ids:
                    reasons.append("style_conflict")
                if supplied_cat is not None and bcat is not None and str(supplied_cat) != str(bcat):
                    reasons.append("category_conflict")
            if b and "gtin" in evidence and norm(b.get("name")) != name:
                reasons.append("barcode_name_conflict")
            if b and "source_link" in evidence and norm(b.get("name")) != name:
                reasons.append("source_name_conflict")
            matches.append({"beer_id": bid, "evidence": sorted(evidence),
                            "active": active(b) if b else None,
                            "style_agrees": norm(row.get("style")) == norm(b.get("style")) if b and row.get("style") and b.get("style") else None,
                            "abv_delta": abs(a - z) if a is not None and z is not None else None,
                            "classification": {"candidate_style_ids": sorted(style_ids),
                                "candidate_cat_id": supplied_cat,
                                "catalog_style_id": b.get("style_id") if b else None,
                                "catalog_cat_id": b.get("cat_id") if b else None,
                                "style_parent_cat_id": self.style_rows.get(str(b.get("style_id")), {}).get("cat_id") if b else None}})
        if len(matches) > 1:
            reasons.append("multiple_catalog_rivals")
        if matches:
            reasons.append("catalog_match_review")
        evidence = row.get("origin_evidence") or []
        if not isinstance(evidence, list):
            evidence = []
        signals = {"us_produced": {"manufacturing", "country_of_origin", "p495", "manufacturer_origin"},
                   "us_market": {"sales_country", "us_retailer", "us_distributor", "ttb_cola"}}
        bucket = row.get("origin_bucket")
        if bucket not in signals:
            reasons.append("origin_review")
        elif not any(isinstance(e, dict) and e.get("signal") in signals[bucket]
                     and country_key(e.get("value")) == "us" for e in evidence):
            reasons.append("source_evidence_review")
        if bucket in signals and any(isinstance(e, dict) and e.get("signal") in signals[bucket]
                and e.get("value") and country_key(e["value"]) != "us" for e in evidence):
            reasons.append("origin_review")
        evidence_text = json.dumps(evidence).lower()
        if any(marker in evidence_text for marker in ("p17_only", "p17-only", "origin_conflict")):
            reasons.append("origin_review")
        action = "hold" if reasons else "new"
        if (len(matches) == 1 and matches[0]["active"] and
            set(matches[0]["evidence"]) & {"source_link", "producer_name"} and
            set(reasons) <= {"catalog_match_review"}):
            action = "link"
        return {"candidate_id": row.get("id", row.get("candidate_key")),
                "payload_sha256": digest(canonical(row)), "producer_ids": sorted(pids),
                "style_ids": sorted(style_ids),
                "existing_pair": row.get("pair") or row.get("cross_match"),
                "prior_review_status": row.get("review_status"),
                "matches": matches, "reasons": sorted(set(reasons)),
                "action": action, "exhaustive": False,
                "scan_scope": "all exact names/GTIN/links and same-producer similarity; aliases limited to supplied reviewed aliases"}

def scope_pool_state(catalog, pool, requested):
    if pool is None:
        return None
    snapshot = catalog["snapshot_scope"]
    expected = set(snapshot["imported_candidate_ids"])
    for bid in requested:
        expected.update(snapshot["batch_candidate_ids"].get(bid, []))
    ids = [p.get("id") for p in pool]
    gaps = []
    if set(ids) != expected or len(ids) != len(set(ids)):
        gaps.append("incomplete_staged_scope")
    if any(digest(canonical(p)) != snapshot["pool_row_sha256"].get(p.get("id")) for p in pool):
        gaps.append("staged_projection_mismatch")
    by_key = collections.defaultdict(list)
    for p in pool:
        by_key[(p.get("candidate_key"), p.get("batch_id"), p.get("source"),
                p.get("source_record_id"), p.get("payload_sha256"))].append(p)
    pairs = collections.defaultdict(list)
    for pair in catalog.get("pairs", []):
        for cid in (pair.get("candidate_id"), pair.get("candidate_id_b")):
            if cid is not None:
                pairs[cid].append(pair)
    return {"gaps": gaps, "by_key": by_key, "ids": set(ids), "pairs": pairs}

def comparison_coverage(catalog, row, result, staged_pool, scope, pool_state):
    """Evaluate only the explicitly requested, snapshot-bound batch scope."""
    reasons = []
    snapshot = catalog["snapshot_scope"]
    if not all(catalog.get("coverage", {}).get(k) is True for k in
               ("active", "archived", "taxonomy", "imported_mappings")):
        reasons.append("incomplete_catalog_coverage")
    if not scope:
        return reasons + ["comparison_scope_required"]
    if (set(scope) != {"kind", "batch_ids", "snapshot_id"} or scope["kind"] != "selected_batches"
        or scope["snapshot_id"] != catalog.get("snapshot_id")
        or not isinstance(scope["batch_ids"], list) or not scope["batch_ids"]
        or any(type(i) is not int or i < 1 for i in scope["batch_ids"])
        or scope["batch_ids"] != sorted(set(scope["batch_ids"]))):
        return reasons + ["invalid_comparison_scope"]
    requested = set(scope["batch_ids"])
    verified = snapshot["batch_counts_verified"]
    if not requested <= set(snapshot["batch_ids"]) or not all(verified.get(i) for i in requested):
        reasons.append("incomplete_staged_scope")
    if staged_pool is None:
        return reasons + ["incomplete_staged_scope"]
    reasons.extend(pool_state["gaps"])
    key, batch, revision = row.get("candidate_key"), row.get("batch_id"), row.get("payload_sha256")
    matches = pool_state["by_key"].get((key, batch, row.get("source"), row.get("source_record_id"), revision), []) if revision else []
    if not key or batch not in requested or len(matches) != 1:
        reasons.append("candidate_revision_outside_scope")
    elif any(row.get(k) is not None and matches[0].get(k) is not None and
             row[k] != matches[0][k] for k in ("name", "brewery_name", "style", "abv", "barcode")):
        reasons.append("candidate_projection_conflict")
    # A reviewed alias is only usable with complete reviewed-registry coverage.
    producer = norm(row.get("brewery_name"))
    canonical_ids = {pid for pid in result["producer_ids"]
                     if any(str(p["id"]) == pid and norm(p.get("name")) == producer for p in catalog["breweries"])}
    if producer and not canonical_ids and not catalog.get("coverage", {}).get("aliases"):
        reasons.append("incomplete_alias_coverage")
    target_id = matches[0].get("id") if len(matches) == 1 else None
    known_ids = pool_state["ids"]
    for pair in pool_state["pairs"].get(target_id, []):
        if pair.get("status") != "distinct":
            reasons.append("existing_pair_review")
        if pair.get("external_ref") or any(i is not None and i not in known_ids
                                           for i in (pair.get("candidate_id"), pair.get("candidate_id_b"))):
            reasons.append("incomplete_pair_endpoint")
    return sorted(set(reasons))

def reconcile(catalog, rows, staged_pool=None, comparison_scope=None):
    index = Index(catalog)
    pool_state = None
    if "snapshot_scope" in catalog and staged_pool is not None and comparison_scope:
        requested = comparison_scope.get("batch_ids", [])
        if isinstance(requested, list) and all(type(b) is int for b in requested):
            imported = set(catalog["snapshot_scope"]["imported_candidate_ids"])
            staged_pool = [p for p in staged_pool if p.get("batch_id") in requested or p.get("id") in imported]
            pool_state = scope_pool_state(catalog, staged_pool, requested)
    evidence_by_revision = collections.defaultdict(list)
    for e in catalog.get("candidate_evidence", []):
        evidence_by_revision[(e.get("source"), str(e.get("source_record_id")),
                              e.get("payload_sha256"))].append(e)
    enriched = []
    for row in rows:
        r = dict(row)
        key = (r.get("source"), str(r.get("source_record_id")), r.get("payload_sha256"))
        evidence = evidence_by_revision.get(key, []) if all(key) else []
        conflict = len(evidence) > 1
        if len(evidence) == 1:
            e = evidence[0]
            for claim in e.get("claims", []):
                field, value = claim.get("field"), claim.get("value")
                if field not in ("producer_name", "producer_city", "producer_country", "producer_domain", "source_producer_id"):
                    continue
                if r.get(field) and strict(r[field]) != strict(value):
                    conflict = True
                elif value:
                    r[field] = value
            if not r.get("origin_evidence"):
                r["origin_evidence"] = e.get("origin_evidence", [])
            elif e.get("origin_evidence") and r["origin_evidence"] != e["origin_evidence"]:
                conflict = True
        if conflict:
            r["_identity_evidence_conflict"] = True
        enriched.append(r)
    rows = enriched
    results = [index.assess(r) for r in rows]
    for row, result in zip(rows, results):
        if row.get("_identity_evidence_conflict"):
            result["reasons"] = sorted(set(result["reasons"] + ["producer_evidence_conflict"]))
            result["action"] = "hold"
    required = ("active", "archived", "aliases", "source_links", "taxonomy", "imported_mappings", "staging_and_pairs_complete")
    coverage = catalog.get("coverage", {})
    legacy_complete = all(coverage.get(k) is True for k in required) and staged_pool is not None
    scope_complete = []
    for row, result in zip(rows, results):
        if "snapshot_scope" in catalog:
            gaps = comparison_coverage(catalog, row, result, staged_pool, comparison_scope, pool_state)
            complete = not gaps
        else:
            complete = legacy_complete
            gaps = [] if complete else ["incomplete_snapshot"]
        scope_complete.append(complete)
        result["coverage"] = {"catalog_complete": all(coverage.get(k) is True for k in ("active", "archived", "taxonomy")),
                              "comparison_complete": complete,
                              "scope": comparison_scope if "snapshot_scope" in catalog else "declared_catalog_scope"}
        if "snapshot_scope" in catalog:
            result["coverage"].update({
                "imported_history_complete": coverage.get("imported_mappings") is True,
                "staged_scope_complete": not any(g in gaps for g in (
                    "comparison_scope_required", "invalid_comparison_scope", "incomplete_staged_scope",
                    "staged_projection_mismatch", "candidate_revision_outside_scope",
                    "candidate_projection_conflict", "incomplete_pair_endpoint")),
                "global_staging_complete": False,
            })
        if gaps:
            result["reasons"] = sorted(set(result["reasons"] + gaps))
            result["action"] = "hold"
        result["exhaustive"] = complete and bool(result["producer_ids"]) and not any(
            reason in result["reasons"] for reason in (
                "producer_homonym", "producer_uncorroborated", "unreviewed_alias",
                "producer_uncertain", "missing_producer_mapping_target"))
    complete = bool(scope_complete) and all(scope_complete)
    pair_keys = set()
    for pair in catalog.get("pairs", []):
        if pair.get("status") != "distinct":
            pair_keys.update(str(pair[k]) for k in ("left_key", "right_key") if pair.get(k) is not None)
    for row, result in zip(rows, results):
        if row.get("candidate_key") is not None and str(row["candidate_key"]) in pair_keys:
            result["reasons"] = sorted(set(result["reasons"] + ["existing_pair_review"]))
            result["action"] = "hold"
    groups = collections.defaultdict(list)
    for i, r in enumerate(rows):
        p = norm(r.get("brewery_name"))
        n = norm(r.get("name"))
        if p and n:
            groups[("name", p, n)].append(i)
        code = barcode_key(r.get("barcode"))
        if code:
            groups[("gtin", code)].append(i)
        if r.get("source") and r.get("source_record_id") is not None:
            groups[("source", r["source"], str(r["source_record_id"]))].append(i)
    edges = set()
    for group in groups.values():
        edges.update(combinations(group, 2))
    # Compare peers sharing a resolved producer, retaining variant differences.
    producer_rows = collections.defaultdict(list)
    for i, result in enumerate(results):
        for pid in result["producer_ids"]:
            producer_rows[pid].append(i)
    for group in producer_rows.values():
        for a, b in combinations(group, 2):
            na, nb = norm(rows[a].get("name")), norm(rows[b].get("name"))
            if similar(na, nb):
                edges.add((a, b))
    for a, b in sorted(edges):
        for i, j in ((a, b), (b, a)):
            results[i].setdefault("rival_row_indices", []).append(j)
            results[i]["reasons"] = sorted(set(results[i]["reasons"] + ["peer_rival"]))
            results[i]["action"] = "hold"
    # Other staged batches are evidence only. Preserve changed source revisions.
    pool_by_source = collections.defaultdict(list)
    pool_by_name = collections.defaultdict(list)
    pool_by_code = collections.defaultdict(list)
    pool_by_producer = collections.defaultdict(list)
    pool_by_producer_id = collections.defaultdict(list)
    for r in staged_pool or ():
        if r.get("source") and r.get("source_record_id") is not None:
            pool_by_source[(r["source"], str(r["source_record_id"]))].append(r)
        if norm(r.get("name")) and norm(r.get("brewery_name")):
            pool_by_name[(norm(r["brewery_name"]), norm(r["name"]))].append(r)
            pool_by_producer[norm(r["brewery_name"])].append(r)
        pkey = norm(r.get("brewery_name"))
        for pid in (index.names.get(pkey, set()) | index.aliases.get(pkey, set()) |
                    index.tentative_aliases.get(pkey, set()) | index.scoped_aliases.get((r.get("source"), pkey), set())):
            pool_by_producer_id[pid].append(r)
        if barcode_key(r.get("barcode")):
            pool_by_code[barcode_key(r["barcode"])].append(r)
    for r, out in zip(rows, results):
        if catalog.get("snapshot_id") and (not r.get("source") or r.get("source_record_id") is None):
            out["reasons"] = sorted(set(out["reasons"] + ["missing_source_identity"]))
            out["action"] = "hold"
        # Ignore only the identical staged revision of this exact candidate.
        # Other source revisions and rows with no stable key remain rivals.
        def is_self(other):
            return (r.get("candidate_key") is not None and
                    r.get("batch_id") is not None and
                    r.get("candidate_key") == other.get("candidate_key") and
                    r.get("batch_id") == other.get("batch_id") and
                    (r["payload_sha256"] == other["payload_sha256"]
                     if r.get("payload_sha256") and other.get("payload_sha256")
                     else canonical(r.get("payload", r)) == canonical(other.get("payload", other))))
        for other in pool_by_source.get((r.get("source"), str(r.get("source_record_id"))), []):
            if is_self(other) and (other.get("review_status") in ("selected", "superseded", "rejected", "imported")
                                   or other.get("matched_beer_id") is not None or other.get("pair")
                                   or other.get("cross_match") or other.get("duplicate_of_candidate_id")):
                out["reasons"] = sorted(set(out["reasons"] + ["prior_decision_review"]))
                out["action"] = "hold"
        rivals = []
        for other in pool_by_source.get((r.get("source"), str(r.get("source_record_id"))), []):
            if is_self(other):
                continue
            rivals.append({"candidate_key": other.get("candidate_key"), "evidence": "same_source",
                           "same_payload": (r["payload_sha256"] == other["payload_sha256"]
                                            if r.get("payload_sha256") and other.get("payload_sha256")
                                            else digest(canonical(r.get("payload", r))) ==
                                                 digest(canonical(other.get("payload", other))))})
        name_key = (norm(r.get("brewery_name")), norm(r.get("name")))
        for other in pool_by_name.get(name_key, []):
            if is_self(other):
                continue
            rivals.append({"candidate_key": other.get("candidate_key"), "evidence": "producer_name"})
        for other in pool_by_producer.get(name_key[0], []):
            if is_self(other):
                continue
            other_name = norm(other.get("name"))
            if other_name != name_key[1] and similar(other_name, name_key[1]):
                rivals.append({"candidate_key": other.get("candidate_key"), "evidence": "similar_name_or_variant"})
        for pid in out["producer_ids"]:
            for other in pool_by_producer_id.get(pid, []):
                if is_self(other):
                    continue
                if similar(norm(other.get("name")), name_key[1]):
                    item = {"candidate_key": other.get("candidate_key"), "evidence": "producer_identity_similarity"}
                    if item not in rivals:
                        rivals.append(item)
        for other in pool_by_code.get(barcode_key(r.get("barcode")), []):
            if is_self(other):
                continue
            rivals.append({"candidate_key": other.get("candidate_key"), "evidence": "gtin"})
        if rivals:
            out["staged_rivals"] = rivals
            out["reasons"] = sorted(set(out["reasons"] + ["staged_rival"]))
            out["action"] = "hold"
    strata = collections.Counter((r.get("source", "unknown"), r.get("origin_bucket") or "unknown",
                                   o["action"]) for r, o in zip(rows, results))
    reasons = collections.Counter(reason for o in results for reason in o["reasons"])
    return {"version": VERSION, "snapshot_id": catalog.get("snapshot_id"), "catalog_sha256": digest(canonical(catalog)),
            "records": len(rows), "peer_edges": len(edges), "declared_coverage_complete": complete,
            "strata": [{"source": s, "origin": o, "action": a, "count": n}
                       for (s, o, a), n in sorted(strata.items())],
            "reasons": dict(sorted(reasons.items())), "results": results}

def profile(catalog):
    producers = {str(p["id"]) for p in catalog["breweries"]}
    styles = {str(s["id"]): s for s in catalog.get("styles", [])}
    cats = {str(c["id"]) for c in catalog.get("categories", [])}
    names, identities, codes = (collections.Counter() for _ in range(3))
    counts = collections.Counter()
    for p in catalog["breweries"]:
        names[norm(p.get("name"))] += 1
        counts["archived_producers"] += not active(p)
    for b in catalog["beers"]:
        counts["inactive_beers"] += not active(b)
        counts["orphan_producer"] += str(b.get("brewery_id")) not in producers
        counts["orphan_style"] += str(b.get("style_id")) not in styles
        counts["orphan_category"] += str(b.get("cat_id")) not in cats
        style = styles.get(str(b.get("style_id")))
        counts["category_style_disagreement"] += bool(style and str(style.get("cat_id")) != str(b.get("cat_id")))
        identities[(str(b.get("brewery_id")), norm(b.get("name")))] += 1
        code = barcode_key(b.get("upc"))
        counts["valid_gtin" if code else "missing_placeholder_or_invalid_gtin"] += 1
        if code:
            codes[code] += 1
        for field, maximum in (("abv", 100), ("ibu", 1000), ("srm", 1000)):
            value = numeric(b.get(field))
            counts[field + "_missing_or_non_numeric"] += value is None
            counts[field + "_out_of_range"] += value is not None and not 0 <= value <= maximum
    for label, counter in (("producer_name", names), ("producer_beer_name", identities), ("gtin", codes)):
        counts[label + "_duplicate_groups"] = sum(n > 1 for n in counter.values())
        counts[label + "_duplicate_rows"] = sum(n for n in counter.values() if n > 1)
    return dict(sorted(counts.items()))
