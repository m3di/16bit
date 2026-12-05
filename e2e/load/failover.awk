# Reads the proxy's access log (log_format `load` in nginx-3.conf) from the kill on, and says how
# many requests nginx sent to more than one instance, because it tried the killed one first,
# and what that cost them. run.sh, run 3.
/ ua="/ {
  total++
  match($0, /ua="[^"]*"/)
  ua = substr($0, RSTART + 4, RLENGTH - 5)
  if (ua !~ /, /) next
  retried++
  match($0, /rt=[0-9.]+/)
  rt = substr($0, RSTART + 3, RLENGTH - 3) + 0
  match($0, /uct="[^",]*/)
  first = substr($0, RSTART + 5, RLENGTH - 5)
  sum += rt
  if (rt > max) max = rt
  # The first connect timed out or failed ("-"), or took most of proxy_connect_timeout.
  if (first == "-" || first + 0 >= 0.2) slow++
}
END {
  printf "after the kill: %d requests through the proxy, %d sent to a second instance", total, retried
  if (retried > 0) {
    printf " (%d after a failed or slow first connect); those took %.0f ms on average, %.0f ms at most", slow, 1000 * sum / retried, 1000 * max
  }
  printf "\n"
}
