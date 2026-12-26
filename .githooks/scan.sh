# shellcheck shell=sh
# Sourced by the hooks: scan_secrets <gitleaks git options> fails on a finding and on a scan that did not run.
scan_secrets() {
  command -v gitleaks >/dev/null || {
    echo "gitleaks is not installed: https://github.com/gitleaks/gitleaks#installing" >&2
    return 1
  }
  # --platform=none: gitleaks logs ERR for a remote URL it cannot turn into links, such as an ssh alias with an underscore.
  # With color.ui or color.diff set to always, gitleaks cannot read git's output and finds nothing.
  scan_n=${GIT_CONFIG_COUNT:-0}
  scan_status=0
  scan_out=$(env GIT_CONFIG_COUNT=$((scan_n + 1)) "GIT_CONFIG_KEY_$scan_n=color.diff" "GIT_CONFIG_VALUE_$scan_n=false" \
    gitleaks git --platform=none --redact --verbose --no-banner --no-color "$@" 2>&1 </dev/null) || scan_status=$?
  # gitleaks logs a failed git call as ERR and still exits 0 with "no leaks found".
  case $scan_out in *" ERR "* | *" FTL "*) scan_status=1 ;; esac
  [ "$scan_status" -eq 0 ] || printf '%s\n' "$scan_out" >&2
  return "$scan_status"
}
