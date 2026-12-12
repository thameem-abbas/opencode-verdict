#!/usr/bin/env bash
# Exercises the `gate pr` verdict matrix against a stubbed `gh`.
# No network, no repository, no GitHub calls.
set -uo pipefail

HERE=$(cd "$(dirname "$0")/.." && pwd)
GATE="$HERE/bin/gate"
TMP=$(mktemp -d)
trap 'rm -r "$TMP"' EXIT

export GATE_STATE_DIR="$TMP/state"
export PATH="$TMP/bin:$PATH"
mkdir -p "$TMP/bin" "$GATE_STATE_DIR"

cat > "$TMP/bin/gh" <<EOF
#!/usr/bin/env bash
case "\$1 \$2" in
  "api rate_limit") exit 0 ;;
  "pr view")   cat "$TMP/pr.json"; exit 0 ;;
  "pr checks") cat "$TMP/checks.json"; exit 0 ;;
esac
exit 0
EOF
chmod +x "$TMP/bin/gh"

OK='[{"name":"build","bucket":"pass","state":"SUCCESS"}]'
FAIL='[{"name":"build","bucket":"fail","state":"FAILURE"},{"name":"test","bucket":"pass","state":"SUCCESS"}]'
PEND='[{"name":"build","bucket":"pending","state":"IN_PROGRESS"}]'
CANCEL='[{"name":"old","bucket":"cancel","state":"CANCELLED"},{"name":"build","bucket":"pass","state":"SUCCESS"}]'

failures=0

case_run() { # case_run <label> <pr-patch-json> <checks-json> <timeout> <expect-verdict> <expect-code>
  local label=$1 patch=$2 checks=$3 tmo=$4 want=$5 wantcode=$6
  python3 - "$patch" "$TMP/pr.json" <<'PY'
import json, sys
base = {"state": "OPEN", "isDraft": False, "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN",
        "reviewDecision": "APPROVED", "mergedAt": None, "autoMergeRequest": None,
        "url": "https://github.com/o/r/pull/999", "number": 999,
        "headRefOid": "aaaa", "mergeCommit": None}
base.update(json.loads(sys.argv[1] or "{}"))
json.dump(base, open(sys.argv[2], "w"))
PY
  printf '%s' "$checks" > "$TMP/checks.json"
  local out code verdict
  out=$("$GATE" pr 999 --timeout "$tmo" 2>&1); code=$?
  verdict=$(sed -n 's/^VERDICT=//p' <<<"$out")
  if [ "$verdict" = "$want" ] && [ "$code" = "$wantcode" ]; then
    printf 'ok    %-38s %s (%s)\n' "$label" "$verdict" "$code"
  else
    printf 'FAIL  %-38s got %s/%s want %s/%s\n' "$label" "$verdict" "$code" "$want" "$wantcode"
    failures=$((failures + 1))
  fi
}

case_run "all green"                        '{}'                                        "$OK"     5 GREEN    0
case_run "green, draft"                     '{"isDraft":true}'                          "$OK"     5 GREEN    0
case_run "green, auto-merge armed"          '{"autoMergeRequest":{"enabledAt":"x"}}'    "$OK"     5 QUEUED   0
case_run "green, superseded cancelled run"  '{}'                                        "$CANCEL" 5 GREEN    0
case_run "failing check"                    '{}'                                        "$FAIL"   5 FAILED   10
case_run "changes requested"                '{"reviewDecision":"CHANGES_REQUESTED"}'    "$OK"     5 BLOCKED  11
case_run "merge conflict"                   '{"mergeStateStatus":"DIRTY","mergeable":"CONFLICTING"}' "$OK" 5 CONFLICT 12
case_run "pending check"                    '{}'                                        "$PEND"   3 TIMEOUT  20
case_run "mergeability unknown"             '{"mergeable":"UNKNOWN"}'                   "$OK"     3 TIMEOUT  20
case_run "merged pr reports merge commit"   '{"state":"MERGED","mergedAt":"2026-12-12T00:00:00Z","mergeCommit":{"oid":"bbbb"}}' "$OK" 5 MERGED 0

# merged must hand over the merge commit, not the head sha
python3 - <<'PY' >/dev/null
PY
merged_sha=$("$GATE" pr 999 --json --timeout 5 | sed -n 's/.*"sha":"\([^"]*\)".*/\1/p')
if [ "$merged_sha" = "bbbb" ]; then
  printf 'ok    %-38s sha=%s\n' "merged hands over merge commit" "$merged_sha"
else
  printf 'FAIL  %-38s sha=%s want bbbb\n' "merged hands over merge commit" "$merged_sha"
  failures=$((failures + 1))
fi

echo
if [ "$failures" -eq 0 ]; then
  echo "all cases passed"
  exit 0
fi
echo "$failures case(s) failed"
exit 1
