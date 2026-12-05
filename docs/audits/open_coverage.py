"""Export registered coverage gaps from the disposition ledger as UTF-8 CSV."""
import csv
import sys
from pathlib import Path

OPEN_DISPOSITIONS = {"保留未覆盖判据，排期补反例", "保留未完全覆盖的约束"}
FIELDS = ["优先级", "编号", "批次", "负责模块", "基线路径", "基线行", "实现或检查位置", "裁决依据或验收动作"]


def main():
    ledger = Path(__file__).with_name("agent-context-disposition.csv")
    with ledger.open(encoding="utf-8-sig", newline="") as source:
        rows = [row for row in csv.DictReader(source) if row["去向"] in OPEN_DISPOSITIONS]
    sys.stdout.reconfigure(encoding="utf-8", newline="")
    writer = csv.DictWriter(sys.stdout, FIELDS, extrasaction="ignore", lineterminator="\n")
    writer.writeheader()
    writer.writerows(sorted(rows, key=lambda row: (row["优先级"], row["编号"])))


if __name__ == "__main__":
    main()
