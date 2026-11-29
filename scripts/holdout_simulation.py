"""Holdout simulation: how often can each vault design exit when some owners never respond?

Model
-----
N owners hold equal shares of one asset. Independently, each owner is *unresponsive*
with probability p (lost keys, inactive wallet, unreachable, or simply refuses).
A buyer is assumed to exist and to pay at least the reserve.

* Baseline (FractionalVault): the buyer must collect 100% of the shares, so the exit
  succeeds only if every owner responds:            P = (1 - p)^N
* Prototype (BuyoutVault): the exit needs a reserve price with a 50% quorum, so it
  succeeds if the responsive owners hold >= 50% of the shares (with equal shares:
  at least ceil(N / 2) of them):                     P = P[Binomial(N, 1 - p) >= ceil(N / 2)]
  After that, startBuyout() and end() need nobody else, and unresponsive owners'
  ETH simply waits in the vault for them.

Both probabilities are computed exactly, and cross-checked with a seeded Monte Carlo.

Writes: data/holdout_exit_probability.csv
        figures/holdout_exit_probability.png
Run:    python scripts/holdout_simulation.py
"""

import csv
import math
from pathlib import Path

import matplotlib

matplotlib.use("Agg")  # no display needed
import matplotlib.pyplot as plt
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
OUT_CSV = ROOT / "data" / "holdout_exit_probability.csv"
OUT_PNG = ROOT / "figures" / "holdout_exit_probability.png"

OWNER_COUNTS = [1, 2, 5, 10, 20, 50, 100]  # same as scripts/measure_gas.js
P_INACTIVE = [0.01, 0.05, 0.10, 0.20]
TRIALS = 100_000
SEED = 42

# Same colours as figures/buyout_vs_baseline_exit_cost.png: baseline orange, buyout blue.
BLUE, ORANGE = "#257de0", "#f47230"
TEXT, MUTED, GRID = "#1f1f1f", "#6b6b6b", "#e6e6e6"


def quorum_owners(n: int) -> int:
    """Owners (with equal shares) needed to reach the vault's 50% quorum."""
    return math.ceil(n / 2)


def baseline_exact(n: int, p: float) -> float:
    return (1 - p) ** n


def buyout_exact(n: int, p: float) -> float:
    q = 1 - p  # probability an owner responds
    k_min = quorum_owners(n)
    return sum(math.comb(n, k) * q**k * p ** (n - k) for k in range(k_min, n + 1))


def monte_carlo(n: int, p: float, rng: np.random.Generator) -> tuple[float, float]:
    responsive = rng.random((TRIALS, n)) >= p
    count = responsive.sum(axis=1)
    baseline = float(np.mean(count == n))
    buyout = float(np.mean(count >= quorum_owners(n)))
    return baseline, buyout


def simulate() -> list[dict]:
    rng = np.random.default_rng(SEED)
    rows = []
    for p in P_INACTIVE:
        for n in OWNER_COUNTS:
            mc_base, mc_buy = monte_carlo(n, p, rng)
            rows.append(
                {
                    "owners": n,
                    "p_inactive": p,
                    "baseline_exact": baseline_exact(n, p),
                    "buyout_exact": buyout_exact(n, p),
                    "baseline_mc": mc_base,
                    "buyout_mc": mc_buy,
                }
            )
    return rows


def write_csv(rows: list[dict]) -> None:
    OUT_CSV.parent.mkdir(parents=True, exist_ok=True)
    with OUT_CSV.open("w", newline="") as f:
        writer = csv.writer(f, lineterminator="\n")
        writer.writerow(["owners", "p_inactive", "baseline_exact", "buyout_exact", "baseline_mc", "buyout_mc"])
        for r in rows:
            writer.writerow(
                [
                    r["owners"],
                    f'{r["p_inactive"]:.2f}',
                    f'{r["baseline_exact"]:.6f}',
                    f'{r["buyout_exact"]:.6f}',
                    f'{r["baseline_mc"]:.6f}',
                    f'{r["buyout_mc"]:.6f}',
                ]
            )


def plot(rows: list[dict]) -> None:
    plt.rcParams.update({"font.size": 9, "text.color": TEXT, "axes.labelcolor": TEXT})
    fig, axes = plt.subplots(1, len(P_INACTIVE), figsize=(11, 3.4), dpi=200, sharey=True)

    for ax, p in zip(axes, P_INACTIVE):
        sub = [r for r in rows if r["p_inactive"] == p]
        x = [r["owners"] for r in sub]
        ax.plot(x, [r["buyout_exact"] for r in sub], color=BLUE, lw=2, marker="s", ms=4.5, label="BuyoutVault (50% quorum)")
        ax.plot(x, [r["baseline_exact"] for r in sub], color=ORANGE, lw=2, marker="o", ms=4.5, label="Baseline (all owners)")

        ax.set_title(f"{p:.0%} of owners unresponsive", loc="left", fontsize=9.5)
        ax.set_xscale("log")
        ax.set_xticks(OWNER_COUNTS)
        ax.set_xticklabels([str(n) for n in OWNER_COUNTS])
        ax.minorticks_off()
        ax.set_xlabel("Number of owners (log scale)")
        ax.set_ylim(-0.02, 1.04)
        ax.grid(axis="y", color=GRID, linewidth=0.8, zorder=0)
        ax.spines[["top", "right"]].set_visible(False)
        ax.spines[["left", "bottom"]].set_color(MUTED)
        ax.tick_params(colors=MUTED)

    axes[0].set_ylabel("Probability the exit can happen")
    axes[0].yaxis.set_major_formatter(matplotlib.ticker.PercentFormatter(1.0))
    handles, labels = axes[0].get_legend_handles_labels()
    fig.legend(handles, labels, loc="lower center", ncol=2, frameon=False, fontsize=8.5)
    fig.tight_layout(rect=(0, 0.08, 1, 1))

    OUT_PNG.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(OUT_PNG)


def main() -> None:
    rows = simulate()
    write_csv(rows)
    plot(rows)
    worst = max(abs(r["baseline_exact"] - r["baseline_mc"]) for r in rows)
    worst = max(worst, max(abs(r["buyout_exact"] - r["buyout_mc"]) for r in rows))
    print(f"Wrote {OUT_CSV.relative_to(ROOT)} and {OUT_PNG.relative_to(ROOT)}")
    print(f"Largest gap between exact and Monte Carlo: {worst:.4f}")


if __name__ == "__main__":
    main()
