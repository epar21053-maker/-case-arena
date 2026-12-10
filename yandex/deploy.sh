#!/usr/bin/env bash
set -Eeuo pipefail

# Case Arena: one-command Yandex Cloud bootstrap.
# Run from the repository root in Yandex Cloud Shell after "yc init".

DB_NAME="${DB_NAME:-case-arena-db}"
RUNTIME_SA_NAME="${RUNTIME_SA_NAME:-case-arena-runtime}"
GATEWAY_SA_NAME="${GATEWAY_SA_NAME:-case-arena-gateway}"
FUNCTION_NAME="${FUNCTION_NAME:-case-arena-api}"
GATEWAY_NAME="${GATEWAY_NAME:-case-arena-api}"
REGION="${YC_REGION:-ru-central1}"

command -v yc >/dev/null || { echo "ERROR: yc CLI is missing. Open Yandex Cloud Shell."; exit 1; }
command -v node >/dev/null || { echo "ERROR: Node.js is missing in this shell."; exit 1; }
command -v npm >/dev/null || { echo "ERROR: npm is missing in this shell."; exit 1; }
command -v zip >/dev/null || { echo "ERROR: zip is missing in this shell."; exit 1; }
command -v jq >/dev/null || { echo "ERROR: jq is missing in this shell."; exit 1; }
command -v curl >/dev/null || { echo "ERROR: curl is missing in this shell."; exit 1; }

FOLDER_ID="${YC_FOLDER_ID:-$(yc config get folder-id 2>/dev/null || true)}"
if [[ -z "$FOLDER_ID" || "$FOLDER_ID" == "null" ]]; then
  read -r -p "Yandex Cloud folder ID: " FOLDER_ID
fi
[[ -n "$FOLDER_ID" ]] || { echo "ERROR: folder ID is required."; exit 1; }

echo "Authenticated account:"
yc iam whoami
echo "Target folder: $FOLDER_ID"
echo "Region: $REGION"
echo
echo "This script creates/updates YDB, a service account, a Cloud Function and an API Gateway."
echo "Yandex Cloud usage may incur charges. Nothing is deleted."
read -r -p "Continue? Type YES: " CONFIRM
[[ "$CONFIRM" == "YES" ]] || { echo "Cancelled."; exit 0; }

yc config set folder-id "$FOLDER_ID" >/dev/null
yc config set region "$REGION" >/dev/null

find_id_by_name() {
  local json="$1" name="$2"
  jq -r --arg n "$name" '.. | objects | select(.name? == $n) | .id? // empty' <<<"$json" | head -n1
}

echo "[1/7] Creating or finding YDB database..."
DB_JSON="$(yc ydb database list --folder-id "$FOLDER_ID" --format json)"
DB_ID="$(find_id_by_name "$DB_JSON" "$DB_NAME")"
if [[ -z "$DB_ID" ]]; then
  yc ydb database create "$DB_NAME" --serverless --folder-id "$FOLDER_ID"
  DB_ID="$(yc ydb database list --folder-id "$FOLDER_ID" --format json | jq -r --arg n "$DB_NAME" '.. | objects | select(.name? == $n) | .id? // empty' | head -n1)"
fi
[[ -n "$DB_ID" ]] || { echo "ERROR: could not resolve YDB database ID."; exit 1; }

DB_INFO=""
for attempt in $(seq 1 60); do
  DB_INFO="$(yc ydb database get --id "$DB_ID" --format json)"
  STATUS="$(jq -r '.status // empty' <<<"$DB_INFO")"
  [[ "$STATUS" == "RUNNING" ]] && break
  echo "YDB status: ${STATUS:-creating}; waiting..."
  sleep 5
done
[[ "$(jq -r '.status // empty' <<<"$DB_INFO")" == "RUNNING" ]] || { echo "ERROR: YDB did not reach RUNNING state."; exit 1; }
YDB_CONNECTION_STRING="$(jq -r '.endpoint // empty' <<<"$DB_INFO")"
[[ "$YDB_CONNECTION_STRING" == grpcs://* && "$YDB_CONNECTION_STRING" == *database=* ]] || {
  echo "ERROR: could not read the full YDB endpoint from CLI output."; exit 1;
}

echo "[2/7] Creating or finding dedicated runtime and gateway service accounts..."
SA_JSON="$(yc iam service-account list --folder-id "$FOLDER_ID" --format json)"
RUNTIME_SA_ID="$(find_id_by_name "$SA_JSON" "$RUNTIME_SA_NAME")"
GATEWAY_SA_ID="$(find_id_by_name "$SA_JSON" "$GATEWAY_SA_NAME")"
if [[ -z "$RUNTIME_SA_ID" ]]; then
  yc iam service-account create --name "$RUNTIME_SA_NAME" --folder-id "$FOLDER_ID"
  RUNTIME_SA_ID="$(yc iam service-account get "$RUNTIME_SA_NAME" --folder-id "$FOLDER_ID" --format json | jq -r '.id')"
fi
if [[ -z "$GATEWAY_SA_ID" ]]; then
  yc iam service-account create --name "$GATEWAY_SA_NAME" --folder-id "$FOLDER_ID"
  GATEWAY_SA_ID="$(yc iam service-account get "$GATEWAY_SA_NAME" --folder-id "$FOLDER_ID" --format json | jq -r '.id')"
fi
[[ -n "$RUNTIME_SA_ID" && "$RUNTIME_SA_ID" != "null" && -n "$GATEWAY_SA_ID" && "$GATEWAY_SA_ID" != "null" ]] || { echo "ERROR: could not resolve service account IDs."; exit 1; }

echo "[3/7] Granting least-privilege YDB access to runtime account..."
DB_BINDINGS="$(yc ydb database list-access-bindings --id "$DB_ID" --format json)"
if ! jq -e --arg sa "$RUNTIME_SA_ID" '[.. | objects | select((.role_id // .roleId // "") == "ydb.editor" and ((.subject.id // .subjectId // "") == $sa))] | length > 0' >/dev/null <<<"$DB_BINDINGS"; then
  yc ydb database add-access-binding --id "$DB_ID" --role ydb.editor --service-account-id "$RUNTIME_SA_ID" --folder-id "$FOLDER_ID"
fi

echo "[4/7] Installing backend dependencies and packaging function..."
cd yandex/backend
npm install --omit=dev
rm -f ../../case-arena-api.zip
zip -qr ../../case-arena-api.zip index.js package.json package-lock.json catalog.json node_modules
cd ../..

echo "[5/7] Creating/updating Cloud Function..."
FUNCTION_JSON="$(yc serverless function list --folder-id "$FOLDER_ID" --format json)"
FUNCTION_ID="$(find_id_by_name "$FUNCTION_JSON" "$FUNCTION_NAME")"
if [[ -z "$FUNCTION_ID" ]]; then
  FUNCTION_ID="$(yc serverless function create --name "$FUNCTION_NAME" --folder-id "$FOLDER_ID" --format json | jq -r '.id')"
fi
[[ -n "$FUNCTION_ID" && "$FUNCTION_ID" != "null" ]] || { echo "ERROR: could not resolve function ID."; exit 1; }

yc serverless function version create \
  --function-id "$FUNCTION_ID" \
  --runtime nodejs22 \
  --entrypoint index.handler \
  --memory 512m \
  --execution-timeout 10s \
  --source-path ./case-arena-api.zip \
  --service-account-id "$RUNTIME_SA_ID" \
  --environment "YDB_CONNECTION_STRING=$YDB_CONNECTION_STRING" \
  --folder-id "$FOLDER_ID"

echo "[6/7] Granting API Gateway permission and creating/updating gateway..."
FUNCTION_BINDINGS="$(yc serverless function list-access-bindings --id "$FUNCTION_ID" --format json)"
if ! jq -e --arg sa "$GATEWAY_SA_ID" '[.. | objects | select((.role_id // .roleId // "") == "functions.functionInvoker" and ((.subject.id // .subjectId // "") == $sa))] | length > 0' >/dev/null <<<"$FUNCTION_BINDINGS"; then
  yc serverless function add-access-binding --id "$FUNCTION_ID" --role functions.functionInvoker --service-account-id "$GATEWAY_SA_ID" --folder-id "$FOLDER_ID"
fi

SPEC_TMP="$(mktemp)"
sed -e "s/FUNCTION_ID/$FUNCTION_ID/g" -e "s/GATEWAY_SERVICE_ACCOUNT_ID/$GATEWAY_SA_ID/g" yandex/api-gateway.openapi.yaml > "$SPEC_TMP"

GATEWAY_JSON="$(yc serverless api-gateway list --folder-id "$FOLDER_ID" --format json)"
GATEWAY_ID="$(find_id_by_name "$GATEWAY_JSON" "$GATEWAY_NAME")"
if [[ -z "$GATEWAY_ID" ]]; then
  yc serverless api-gateway create --name "$GATEWAY_NAME" --spec "$SPEC_TMP" --execution-timeout 10s --folder-id "$FOLDER_ID"
else
  yc serverless api-gateway update --id "$GATEWAY_ID" --spec "$SPEC_TMP" --folder-id "$FOLDER_ID"
fi
rm -f "$SPEC_TMP"

GATEWAY_JSON="$(yc serverless api-gateway list --folder-id "$FOLDER_ID" --format json)"
GATEWAY_INFO="$(jq -c --arg n "$GATEWAY_NAME" '[.. | objects | select(.name? == $n)][0] // {}' <<<"$GATEWAY_JSON")"
GATEWAY_DOMAIN="$(jq -r '.domain // empty' <<<"$GATEWAY_INFO")"
GATEWAY_ID="$(jq -r '.id // empty' <<<"$GATEWAY_INFO")"
[[ -n "$GATEWAY_DOMAIN" ]] || {
  GATEWAY_INFO="$(yc serverless api-gateway get --id "$GATEWAY_ID" --format json)"
  GATEWAY_DOMAIN="$(jq -r '.domain // empty' <<<"$GATEWAY_INFO")"
}
[[ -n "$GATEWAY_DOMAIN" ]] || { echo "ERROR: gateway was created but its domain could not be read."; exit 1; }

API_URL="https://$GATEWAY_DOMAIN"
echo "[7/7] Checking API health..."
HEALTH_OK=0
for attempt in $(seq 1 20); do
  if curl -fsS "$API_URL/api/health"; then
    echo
    HEALTH_OK=1
    break
  fi
  echo "Waiting for gateway/function..."
  sleep 5
done
[[ "$HEALTH_OK" == "1" ]] || { echo "ERROR: API health check failed. Check Cloud Function logs before publishing."; exit 1; }

cat > yandex-config.js <<EOF
/* Generated by yandex/deploy.sh. */
window.CASE_ARENA_API_URL = "$API_URL";
EOF

echo
echo "=============================================="
echo "Case Arena backend resources created."
echo "REST API: $API_URL"
echo "Health:   $API_URL/api/health"
echo "Config written to: yandex-config.js"
echo "Upload the updated game build to Yandex Games."
echo "=============================================="
