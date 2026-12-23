#!/usr/bin/env bash
# Cikka production monitoring: log-based metrics + alert policies + (optional) DB backups.
# Run once from Cloud Shell or any machine with gcloud logged in:
#   ALERT_EMAIL=you@example.com bash infra/gcp/setup-monitoring.sh
# Optional: SQL_INSTANCE=<cloud-sql-instance-name> to also turn on automatic backups + point-in-time recovery.
# Safe to re-run: existing metrics / policies with the same name are skipped.
set -uo pipefail

PROJECT="${PROJECT:-cikka-application}"
REGION="${REGION:-asia-south1}"
SERVICE="${SERVICE:-cikka-backend}"
: "${ALERT_EMAIL:?Set ALERT_EMAIL=you@example.com}"

BASE='resource.type="cloud_run_revision" AND resource.labels.service_name="'"$SERVICE"'"'
has() { printf '(textPayload:"%s" OR jsonPayload.message:"%s")' "$1" "$1"; }

echo "== Notification channel (email: $ALERT_EMAIL)"
CHANNEL=$(gcloud beta monitoring channels list --project "$PROJECT" \
  --filter="type=email AND labels.email_address=$ALERT_EMAIL" --format="value(name)" | head -n1)
if [ -z "$CHANNEL" ]; then
  CHANNEL=$(gcloud beta monitoring channels create --project "$PROJECT" \
    --display-name="Cikka alerts ($ALERT_EMAIL)" --type=email \
    --channel-labels="email_address=$ALERT_EMAIL" --format="value(name)")
fi
echo "channel: $CHANNEL"

# name | log filter | alert display name | documentation shown in the alert email
METRICS=(
  "cikka_alert_any|$BASE AND $(has '[ALERT]')|Cikka: [ALERT] line in backend logs|Something needs a human. Open Cloud Run logs and search [ALERT]. Common: Hubble order pending, refund retry failing, payment reconcile."
  "cikka_boot_refused|$BASE AND ($(has 'Refusing to start') OR $(has 'Refusing to start in production'))|Cikka: backend refused to start|A new revision is failing the boot checks (missing env var). The log names the variables. Cloud Run keeps the previous revision serving."
  "cikka_setu_webhook_problem|$BASE AND ($(has 'BillPay webhook') AND ($(has 'not configured') OR $(has 'Processing failed')))|Cikka: Setu webhook rejected or failed|Bill payment status will not update. Check SETU_BILLPAY_WEBHOOK_API_KEY and the webhook URL in Setu."
  "cikka_razorpay_webhook_problem|$BASE AND ($(has 'RECONCILE_ALERT') OR $(has 'webhook signature') OR $(has 'RAZORPAY_WEBHOOK_SECRET is not'))|Cikka: Razorpay webhook / reconcile problem|A captured payment without an order, or webhook signature failures. Check Razorpay dashboard webhook secret."
  "cikka_cron_lock_error|$BASE AND $(has '[cron-lock]')|Cikka: cron lock errors|Scheduled jobs are being skipped because the database lock could not be checked."
  "cikka_sms_failure|$BASE AND ($(has 'MSG91 Warning') OR $(has 'MSG91 OTP delivery failed') OR $(has '[alt-phone] SMS send failed'))|Cikka: OTP SMS failures|Users may not receive login / alternate-number OTPs. Check MSG91 credit, template ids and DLT."
)

for row in "${METRICS[@]}"; do
  IFS='|' read -r NAME FILTER DISPLAY DOC <<<"$row"
  echo "== Metric $NAME"
  if gcloud logging metrics describe "$NAME" --project "$PROJECT" >/dev/null 2>&1; then
    echo "   exists, skipped"
  else
    gcloud logging metrics create "$NAME" --project "$PROJECT" \
      --description="$DISPLAY" --log-filter="$FILTER" || echo "   FAILED to create metric $NAME"
  fi
  if gcloud alpha monitoring policies list --project "$PROJECT" --filter="displayName=\"$DISPLAY\"" --format="value(name)" 2>/dev/null | grep -q .; then
    echo "   policy exists, skipped"
    continue
  fi
  TMP=$(mktemp)
  cat >"$TMP" <<JSON
{
  "displayName": "$DISPLAY",
  "combiner": "OR",
  "conditions": [{
    "displayName": "$NAME > 0",
    "conditionThreshold": {
      "filter": "metric.type=\"logging.googleapis.com/user/$NAME\" AND resource.type=\"cloud_run_revision\"",
      "comparison": "COMPARISON_GT",
      "thresholdValue": 0,
      "duration": "0s",
      "aggregations": [{ "alignmentPeriod": "300s", "perSeriesAligner": "ALIGN_SUM", "crossSeriesReducer": "REDUCE_SUM" }],
      "trigger": { "count": 1 }
    }
  }],
  "alertStrategy": { "notificationRateLimit": { "period": "3600s" }, "autoClose": "86400s" },
  "notificationChannels": ["$CHANNEL"],
  "documentation": { "content": "$DOC", "mimeType": "text/markdown" }
}
JSON
  gcloud alpha monitoring policies create --project "$PROJECT" --policy-from-file="$TMP" >/dev/null \
    && echo "   alert policy created" || echo "   FAILED to create policy for $NAME"
  rm -f "$TMP"
done

echo "== Alert: Cloud Run 5xx responses (> 10 in 5 minutes)"
DISPLAY="Cikka: backend 5xx spike"
if gcloud alpha monitoring policies list --project "$PROJECT" --filter="displayName=\"$DISPLAY\"" --format="value(name)" 2>/dev/null | grep -q .; then
  echo "   policy exists, skipped"
else
  TMP=$(mktemp)
  cat >"$TMP" <<JSON
{
  "displayName": "$DISPLAY",
  "combiner": "OR",
  "conditions": [{
    "displayName": "5xx > 10 / 5 min",
    "conditionThreshold": {
      "filter": "metric.type=\"run.googleapis.com/request_count\" AND resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"$SERVICE\" AND metric.labels.response_code_class=\"5xx\"",
      "comparison": "COMPARISON_GT",
      "thresholdValue": 10,
      "duration": "0s",
      "aggregations": [{ "alignmentPeriod": "300s", "perSeriesAligner": "ALIGN_SUM", "crossSeriesReducer": "REDUCE_SUM" }]
    }
  }],
  "alertStrategy": { "notificationRateLimit": { "period": "3600s" }, "autoClose": "86400s" },
  "notificationChannels": ["$CHANNEL"],
  "documentation": { "content": "The API is returning many 5xx errors. Check Cloud Run logs and the database.", "mimeType": "text/markdown" }
}
JSON
  gcloud alpha monitoring policies create --project "$PROJECT" --policy-from-file="$TMP" >/dev/null \
    && echo "   alert policy created" || echo "   FAILED to create 5xx policy"
  rm -f "$TMP"
fi

echo "== Cloud Run: one warm instance + CPU always allocated (node-cron timers only run while CPU is allocated)"
gcloud run services update "$SERVICE" --region "$REGION" --project "$PROJECT" --min-instances=1 --no-cpu-throttling \
  || echo "   could not update min-instances (check permissions)"

if [ -n "${SQL_INSTANCE:-}" ]; then
  echo "== Cloud SQL backups + point-in-time recovery on $SQL_INSTANCE"
  gcloud sql instances patch "$SQL_INSTANCE" --project "$PROJECT" \
    --backup-start-time=21:00 --enable-point-in-time-recovery --retained-backups-count=14 \
    || echo "   could not patch the SQL instance (check name / permissions)"
else
  echo "== Skipped Cloud SQL backups (set SQL_INSTANCE=<name> to enable). Find the name: gcloud sql instances list"
fi

echo
echo "Done. Still manual (needs the console): the uptime check, see docs/OPERATIONS.md section 3."
