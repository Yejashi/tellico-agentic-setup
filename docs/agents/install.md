# Install, rendering and drift

Read before changing `install.sh`, `uninstall.sh`, `doctor.sh`, `lib/checks.sh`
or adding a placeholder. Moved out of `AGENTS.md` on 2026-12-15 so that it is not sent with every
request; `AGENTS.md` keeps the rules in short.

## Editing config or prompts does nothing until you install

`config/opencode.json`, `pi/`, `crush/`, `hermes/`, `prompts/`, `skills/` and the
`plugins/` files are templates.
Every harness reads the installed copies under `~/.config/tellico-qwen/`.
`config/opencode.json`, `pi/models.json` and `hermes/config.yaml` are
substituted rather than copied, by
`tellico_render_config`: `__TELLICO_BASE_URL_0__` and
`__TELLICO_BASE_URL_1__` become loopback tunnel ports or gateway node paths
depending on the mode, `__TELLICO_PLUGIN_DIR__` becomes the installed plugin
directory, and `__TELLICO_CONFIG_DIR__` becomes the configuration directory, so
never hardcode any of them back in. `hermes/config.yaml` goes through
`tellico_render_hermes_config`, which adds the three node-dependent
placeholders and renders the file once per lead node. Whatever the fingerprint
in `tellico_config_fingerprint` -- or `tellico_hermes_fingerprint` for the
YAML one -- puts back has to match, or `./doctor.sh` reports a rendered file as
drifted on every device. A change to this repo has no effect
until `./install.sh --no-start` copies it across, and every harness loads its
configuration and extensions once at startup, so the user must then restart
their session. Say so explicitly when handing back a change to any of them.

`./doctor.sh` now detects this: `tellico_check_drift` compares every installed
copy with the checkout and its `installed` line says which ones are stale.

## Shared checks and drift

- `lib/checks.sh` holds shared validation used by both `install.sh` and
  `doctor.sh`. Add checks there, not in one caller. `tellico_base_url` and
  `tellico_render_config` live there for the same reason: they are the only
  places that know which placeholders `config/opencode.json` has, and
  `install.sh` renders with them while `tellico_check_drift` compares against
  them. A new placeholder goes in `tellico_render_config`, never in a caller's
  own `sed`.
- `tellico_check_drift` compares the installed copies with this checkout and is
  what makes the install gap in `AGENTS.md` visible instead of merely documented. It
  compares `opencode.json` through `tellico_config_fingerprint`, which puts the
  per-device substitutions back, so drift means "no longer this repository's
  config" and not "installed for a different mode or port". Whether the
  endpoints are the right ones is `tellico_check_config`'s job and the gateway
  probe's.
- Never name a `__TELLICO_*` placeholder in the prose of a template. Rendering
  is a plain `sed` over the whole file, so a placeholder mentioned in a comment
  is substituted too, and every installed copy then reads as drifted.
