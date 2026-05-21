#!/usr/bin/env bash
# Dump uptime-kuma's sqlite tables we care about into a single JSON file.
# Run from a workstation with kubectl access to the cluster hosting uptime-kuma.
#
# Usage:
#   ./dump-kuma.sh <namespace> <pod-name> [output-path]
#
# Example (TWC prod):
#   ./dump-kuma.sh default uptime-kuma-b75cf49b4-7j5mk /tmp/kuma-dump.json
set -euo pipefail

NAMESPACE="${1:?usage: $0 <namespace> <pod-name> [output]}"
POD="${2:?usage: $0 <namespace> <pod-name> [output]}"
OUTPUT="${3:-/tmp/kuma-dump.json}"
CONTEXT="${KUBECTL_CONTEXT:-}"

CTX_FLAG=""
if [[ -n "$CONTEXT" ]]; then
  CTX_FLAG="--context=$CONTEXT"
fi

echo "Dumping uptime-kuma data from $NAMESPACE/$POD → $OUTPUT"

# Build a single JSON object with three top-level arrays. The importer reads
# this shape. Streams selectively — we never copy the whole sqlite file.
kubectl $CTX_FLAG -n "$NAMESPACE" exec "$POD" -- sh -c '
  echo "{"
  echo "  \"monitors\":"
  sqlite3 /app/data/kuma.db -json "SELECT id,name,type,url,hostname,port,method,body,headers,interval,retry_interval,maxretries,timeout,upside_down,accepted_statuscodes_json,active,description,json_path,expected_value,json_path_operator,keyword,parent FROM monitor WHERE active=1"
  echo ","
  echo "  \"status_pages\":"
  sqlite3 /app/data/kuma.db -json "SELECT id,slug,title,description,icon,theme,published,show_tags,password,footer_text FROM status_page"
  echo ","
  echo "  \"groups\":"
  sqlite3 /app/data/kuma.db -json "SELECT id,name,public,active,weight,status_page_id FROM \"group\""
  echo ","
  echo "  \"monitor_groups\":"
  sqlite3 /app/data/kuma.db -json "SELECT id,monitor_id,group_id,weight,send_url,custom_url FROM monitor_group"
  echo "}"
' > "$OUTPUT"

echo "✓ Wrote $OUTPUT"
echo
echo "Summary:"
python3 -c "
import json
d = json.load(open('$OUTPUT'))
for k in ('monitors', 'status_pages', 'groups', 'monitor_groups'):
    print(f'  {k}: {len(d[k])}')
"
