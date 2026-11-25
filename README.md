# model-router

A Claude Code mod that routes each turn to the cheapest adequate model and shows token spend per model in a live pane.

How it works: when you submit a prompt, a Haiku classifier rates it simple, moderate or hard. Simple turns run on Haiku at low effort, moderate turns on Sonnet at medium effort, hard turns stay on the session model. Every request of a turn uses the same model, and no model switch is made once the context exceeds 60k tokens, because prompt caches are model-scoped and re-caching costs more than the switch saves. Explore and web-fetch subagents are sent to Haiku. Every completed turn, main or subagent, is tallied by the model that answered, priced at list rates, and compared with what the session's starting model would have cost.

Commands: `/router` shows status; `/router auto|effort|off` sets the mode (effort-only never changes the model); `/router pin <model>` and `/router unpin` force one model; `/router pane` reopens the dashboard; `/router reset` zeroes the tallies. Mode and pin persist across sessions.

## Install

At the prompt of a terminal session:

```
/plugin install model-router --marketplace madhavanmanoj-creator/model-router
```

Answer `y` to add the marketplace, then choose a scope (user scope loads it in every session).

From a shell:

```
claude plugin install model-router --marketplace madhavanmanoj-creator/model-router
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `madhavanmanoj-creator/model-router`, then Add plugin.

This is a private repository: it installs only for GitHub accounts that can read it, on a machine that already holds a git credential for github.com (an SSH key, or `gh auth login` followed by `gh auth setup-git`). The install never prompts for one.

Requires Claude Code 2.1.330 or newer.
