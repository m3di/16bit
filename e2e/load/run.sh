#!/usr/bin/env bash
# The load test (M7-10, Q7): three k6 runs (load.js) against the stack in compose.yaml. CI only,
# from .github/workflows/load.yml: never on a laptop (CLAUDE.md, "Keep local runs light").
#
#   1. One instance: the throughput at one instance. Correctness is gated, the budgets recorded.
#   2. Three instances: the throughput at three, and every gate. Feed sockets must be on every
#      instance, so "whichever instance" is tested.
#   3. Three instances, one killed with SIGKILL mid-run, once it has answered writes: every gate,
#      allowing only the requests in flight on it to fail (and be retried).
#
# Needs the image loaded as 16bit:local. Leaves results/*.json, and on GitHub writes the job
# summary. Exits non-zero if any run failed; the stack is left up for the caller's logs.
set -euo pipefail
cd "$(dirname "$0")"

compose() { docker compose --file compose.yaml "$@"; }
PEOPLE=50
LOAD_SECONDS=120
# Seconds of writes that must be left after the kill in run 3.
KILL_MARGIN=40
status=0

# Sums the lines of one instance's /metrics that match every pattern; 0 when it is down.
metric() {
  local app=$1
  shift
  local text
  text=$(compose exec -T "$app" wget -qO- http://127.0.0.1:3000/metrics 2>/dev/null) || {
    echo 0
    return
  }
  text=$(grep -v '^#' <<<"$text" || true)
  for pattern in "$@"; do text=$(grep -F -- "$pattern" <<<"$text" || true); done
  awk '{ s += $NF } END { print s + 0 }' <<<"$text"
}
sockets() { metric "$1" 'sixteenbit_feed_sockets'; }
patches() { metric "$1" 'sixteenbit_http_requests_total{' 'method="PATCH"' 'status="200"'; }

# Waits until all the people's sockets are open and every instance named holds some.
spread() {
  local deadline=$((SECONDS + 90)) line total ok n
  while :; do
    line='' total=0 ok=1
    for app in "$@"; do
      n=$(sockets "$app")
      line="$line $app=$n"
      total=$((total + n))
      [ "$n" -gt 0 ] || ok=0
    done
    if [ "$ok" = 1 ] && [ "$total" -ge "$PEOPLE" ]; then
      echo "feed sockets:$line"
      return 0
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "feed sockets never reached every instance:$line" >&2
      return 1
    fi
    sleep 1
  done
}

# run_k6 <label> [-e NAME=value ...]
run_k6() {
  local label=$1
  shift
  compose --profile tools run --rm -T -e RUN_LABEL="$label" "$@" k6 run --quiet /load/load.js
}

proxy() {
  PROXY_CONF=$1 compose up --detach --wait --force-recreate proxy
}

mkdir -p .state results
chmod 777 results
rm -f results/*.json

compose up --detach --wait db
compose run --rm migrate
compose run --rm migrate node src/seed-large.ts --project --force
compose up --detach --wait app1
proxy nginx-1.conf
# Agent secrets and session cookies: to the file only, never to the log.
compose --profile tools run --rm -T prepare >.state/state.json

echo '::group::Run 1: one instance'
run_k6 one-instance -e INSTANCES=1 -e GATE_BUDGETS=0 -e SATURATION_SECONDS=30 || status=1
echo '::endgroup::'

echo '::group::Run 2: three instances'
compose up --detach --wait app2 app3
proxy nginx-3.conf
run_k6 three-instances -e INSTANCES=3 -e SATURATION_SECONDS=30 &
k6=$!
spread app1 app2 app3 | tee results/spread-three-instances.txt || status=1
wait "$k6" || status=1
echo '::endgroup::'

echo '::group::Run 3: three instances, one killed mid-run'
before=$(patches app2)
started=$SECONDS
# At most one request in flight per VU (15 agents and 50 people) can die with the instance.
run_k6 three-instances-kill -e INSTANCES=3 -e KILL=1 -e MAX_TRANSPORT_FAILURES=65 -e RECONNECT_MS=5000 \
  -e LOAD_SECONDS="$LOAD_SECONDS" &
k6=$!
spread app1 app2 app3 | tee results/spread-three-instances-kill.txt || status=1
# Mid-run, once app2 has answered writes of this run, so some of them are on it, and with at
# least KILL_MARGIN seconds of writes left after it, counted from k6's start. Past that the kill
# would test nothing, so the run fails instead.
kill_by=$((started + LOAD_SECONDS - KILL_MARGIN))
until [ "$(patches app2)" -ge $((before + 100)) ] || [ "$SECONDS" -ge "$kill_by" ]; do sleep 1; done
answered=$(($(patches app2) - before))
killed_at=''
if [ "$answered" -ge 100 ]; then
  echo "app2 answered $answered patches, $((SECONDS - started)) s after k6 started; killing it"
  killed_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  compose kill -s SIGKILL app2
else
  echo "app2 answered only $answered patches in $((SECONDS - started)) s, and less than" \
    "$KILL_MARGIN s of writes would be left: not killing it, failing the run" >&2
  status=1
fi
wait "$k6" || status=1

# What the proxy did after the kill, from its access log (no paths): the requests it sent to
# more than one instance (it tried app2 first and moved on), and what that cost them.
if [ -n "$killed_at" ]; then
  compose logs --no-color --no-log-prefix --since "$killed_at" proxy 2>/dev/null |
    awk -f failover.awk | tee results/failover.txt
fi
echo '::endgroup::'

# Every person checked every one-shot item the agents were answered for: if GET /changes had
# dropped one, the people's comparison would miss it on both sides. A k6 threshold reads one
# metric only, so this one is checked here.
for f in results/one-instance.json results/three-instances.json results/three-instances-kill.json; do
  [ -f "$f" ] || continue
  if ! jq -e '.oneShotCreated > 0 and .oneShotCheckedPerPerson >= .oneShotCreated' "$f" >/dev/null; then
    jq -r '"\(.label): \(.oneShotCreated) one-shot items created, but \(.oneShotCheckedPerPerson) checked per person"' "$f" >&2
    status=1
  fi
done

# The job summary: one row per run.
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo '## Load test (M7-10)'
    echo
    echo '| Run | Instances | Requests | Writes acked (per s) | Saturation view reads/s | p95 view data | p95 get item | p95 create | p95 patch | p95 MCP patch | p95 claim | Lost | One-shot items per person | Feed missed | Reconnects | Caught up on resume | Transport failures | Failed thresholds |'
    echo '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|'
    for f in results/one-instance.json results/three-instances.json results/three-instances-kill.json; do
      [ -f "$f" ] || continue
      jq -r '[
        .label + (if .kill then " (one killed)" else "" end),
        .instances, .requests,
        "\(.writesAcked) (\(.writesPerSecond * 10 | round / 10))",
        (if .saturation then (.saturation.readsPerSecond * 10 | round / 10) else "" end),
        (.p95 | ."view-data", ."get-item", .create, .patch, ."mcp-patch", ."mcp-claim" | if . == null then "" else "\(round) ms" end),
        .lostWrites, .oneShotCheckedPerPerson, .feedMissed, .feedReconnects, .feedCaughtUp, .transportFailures,
        (if (.thresholdsFailed | length) == 0 then "none" else (.thresholdsFailed | join(", ")) end)
      ] | "| " + (map(tostring) | join(" | ")) + " |"' "$f"
    done
    echo
    echo 'Budgets (p95): view data 2000 ms, single-item reads and writes over HTTP and MCP 500 ms. Gated at three instances only; the throughput is recorded, not gated (Q7).'
    echo
    cat results/spread-*.txt results/failover.txt 2>/dev/null | sed 's/^/- /'
  } >>"$GITHUB_STEP_SUMMARY"
fi

exit "$status"
