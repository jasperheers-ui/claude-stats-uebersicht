# stats-uebersicht

Ein Mod für Claude Code, auch für den Code-Tab der Claude-Desktop-App. Bei jeder neuen Session zeigt er deine Nutzung wie `/stats` als Band über dem Eingabefeld.

- **Eingeklappt:** Tokens gesamt, aktuelle Serie und ein Mini-Verlauf der letzten 14 Tage.
- **„Details“** klappt das Band nach oben auf. Links ist eine Aktivitäts-Heatmap (mit Tooltips beim Drüberfahren), in der Mitte Tokens gesamt und deine Kennzahlen (Sessions, längste Session, Serien, aktive Tage, aktivster Tag), rechts die Tokens nach Art und Modell. „Weniger“ klappt es wieder zu.
- **`/stats-uebersicht`** klappt die Details auf und rechnet neu.

Die Zahlen werden lokal aus deinen Session-Dateien unter `~/.claude/projects` berechnet, so wie die Statistik der App zählt: nur Sessions, die du selbst gestartet hast, Tokens inklusive Cache. Es wird nichts verschickt.

## Installieren

In einem Terminal mit Claude Code, an der Eingabe:

```
/plugin install stats-uebersicht --marketplace jasperheers-ui/claude-stats-uebersicht
```

Bei `Add marketplace?` mit `y` bestätigen, dann den Scope `user` mit Enter wählen.

Oder direkt in der Shell:

```
claude plugin install stats-uebersicht --marketplace jasperheers-ui/claude-stats-uebersicht
```

In der Desktop-App, wo `/plugin` nicht läuft: Klick auf **+** neben dem Eingabefeld, dann **Plugins**, **Add marketplace** mit `jasperheers-ui/claude-stats-uebersicht`, dann **Add plugin**.

Der Mod wirkt in jeder neuen Session. Eine schon offene Session holt ihn mit `/reload-plugins`.

## Abschalten

Desktop-App: **+** → **Plugins** → `stats-uebersicht` ausschalten. Im Terminal: `claude plugin disable stats-uebersicht@jasperheers-mods` (oder `uninstall`).
