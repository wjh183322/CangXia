"""Build the self-contained, pinned first-install kit for a given NAS IPv4 address."""
import argparse
from ipaddress import IPv4Address
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

source = Path(__file__).resolve().parent
repo = source.parents[1]
parser = argparse.ArgumentParser()
parser.add_argument("address", type=IPv4Address, nargs="?", help="preset the NAS address for a private install kit")
parser.add_argument("output", type=Path)
args = parser.parse_args()
project = "cangxia-server"
compose = (source / "compose.yaml").read_text(encoding="utf-8")
guide = (source / "安装说明.txt").read_text(encoding="utf-8")
if args.address:
    compose = compose.replace("NAS_HOST", str(args.address))
    guide = guide.replace("NAS_HOST", str(args.address))
else:
    compose = compose.replace("NAS_HOST", "${CANGXIA_HOST:?Set CANGXIA_HOST to your NAS hostname or LAN IP}")
    guide = guide.replace("https://NAS_HOST:24448", "https://你的NAS地址:24448").replace(
        "环境变量和额外挂载留空", "在项目环境变量中填写 CANGXIA_HOST 为你的 NAS 主机名或局域网 IP，额外挂载留空")
files = {"compose.yaml": compose.encode(), "安装说明.txt": guide.encode()}
files["prepare.mjs"] = (source / "prepare.mjs").read_text(encoding="utf-8").encode()
files["install/first-install"] = (project + "\n").encode()
for name in ["chromium-seccomp.json", "chromium-seccomp.LICENSE"]:
    files[name] = (repo / "feasibility/nas-b" / name).read_bytes()
with ZipFile(args.output, "x") as archive:
    for name, data in files.items():
        entry = ZipInfo(f"{project}/{name}")
        entry.create_system = 3
        entry.external_attr = 0o100644 << 16
        archive.writestr(entry, data, compress_type=ZIP_DEFLATED)
