"""Compare the exit under the baseline vault with the exit under BuyoutVault.

Reads:  data/exit_cost_vs_owners.csv          (baseline, written by scripts/measure_gas.js)
        data/buyout_exit_cost_vs_owners.csv   (prototype, written by scripts/measure_gas.js)
Writes: figures/buyout_vs_baseline_exit_cost.png

Left panel:  gas that must be spent before the buyer holds the asset
             (baseline: every owner's transfer + redeem;
              buyout:   votes up to the 50% quorum + startBuyout + end).
Right panel: how many owners must act before the exit can happen.

Run:    python scripts/plot_buyout_vs_baseline.py
"""

import csv
from pathlib import Path

import matplotlib

matplotlib.use("Agg")  # no display needed
import matplotlib.pyplot as plt

ROOT = Path(__file__).resolve().parent.parent
BASELINE = ROOT / "data" / "exit_cost_vs_owners.csv"
BUYOUT = ROOT / "data" / "buyout_exit_cost_vs_owners.csv"
OUT = ROOT / "figures" / "buyout_vs_baseline_exit_cost.png"

# Categorical slots in fixed order; each series keeps its colour in both panels.
BLUE, ORANGE, AQUA = "#257de0", "#f47230", "#00b894"
TEXT, MUTED, GRID = "#1f1f1f", "#6b6b6b", "#e6e6e6"


def read_rows(path):
    with path.open(newline="") as f:
        return list(csv.DictReader(f))


def main() -> None:
    base = read_rows(BASELINE)
    buy = read_rows(BUYOUT)

    b_owners = [int(r["owners"]) for r in base]
    b_gas = [int(r["total_gas"]) / 1e6 for r in base]

    series = {}
    for scenario in ("equal", "sponsor50"):
        rows = [r for r in buy if r["scenario"] == scenario]
        series[scenario] = {
            "owners": [int(r["owners"]) for r in rows],
            "gas": [int(r["critical_path_gas"]) / 1e6 for r in rows],
            "voters": [int(r["voters_needed"]) for r in rows],
        }

    lines = [
        # label, x, y-gas, y-actors, colour, marker
        ("Baseline: all owners transfer, then redeem", b_owners, b_gas, b_owners, ORANGE, "o"),
        (
            "Buyout, equal split: votes to quorum + auction",
            series["equal"]["owners"],
            series["equal"]["gas"],
            series["equal"]["voters"],
            BLUE,
            "s",
        ),
        (
            "Buyout, one holder owns 50%",
            series["sponsor50"]["owners"],
            series["sponsor50"]["gas"],
            series["sponsor50"]["voters"],
            AQUA,
            "^",
        ),
    ]
    short = ["Baseline", "Buyout, equal split", "Buyout, 50% holder"]

    plt.rcParams.update({"font.size": 9, "text.color": TEXT, "axes.labelcolor": TEXT})
    fig, (ax_gas, ax_act) = plt.subplots(1, 2, figsize=(10, 4.2), dpi=200)

    act_max = max(max(line[3]) for line in lines)
    for (label, x, y_gas, y_act, colour, marker), name in zip(lines, short):
        for ax, y in ((ax_gas, y_gas), (ax_act, y_act)):
            # A line ending on the floor gets its label lifted clear of the x-axis.
            lift = 7 if ax is ax_act and y[-1] < 0.05 * act_max else 0
            ax.plot(x, y, color=colour, linewidth=2, marker=marker, markersize=5, label=label, zorder=3)
            # Direct label at the right end of each line, in text colour (identity comes from the mark).
            ax.annotate(
                name,
                xy=(x[-1], y[-1]),
                xytext=(6, lift),
                textcoords="offset points",
                va="center",
                fontsize=8,
                color=TEXT,
            )

    ax_gas.set_title("Gas spent before the buyer holds the asset", loc="left", fontsize=10)
    ax_gas.set_ylabel("Gas (millions)")
    ax_act.set_title("Owners who must act before the exit", loc="left", fontsize=10)
    ax_act.set_ylabel("Owners (count)")

    for ax in (ax_gas, ax_act):
        ax.set_xlabel("Number of share owners")
        ax.set_xlim(0, 125)  # room for the direct labels
        ax.set_ylim(bottom=0)
        ax.grid(axis="y", color=GRID, linewidth=0.8, zorder=0)
        ax.spines[["top", "right"]].set_visible(False)
        ax.spines[["left", "bottom"]].set_color(MUTED)
        ax.tick_params(colors=MUTED)

    handles, labels = ax_gas.get_legend_handles_labels()
    fig.legend(handles, labels, loc="lower center", ncol=3, frameon=False, fontsize=8)
    fig.tight_layout(rect=(0, 0.07, 1, 1))

    OUT.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(OUT)
    print(f"Wrote {OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
