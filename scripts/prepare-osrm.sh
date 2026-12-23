#!/bin/sh
set -eu
# Pass a regional OpenStreetMap extract. Build into a fresh directory.
dir=${OSRM_DATA_DIR:-"$PWD/.osrm"}
mkdir -p "$dir"
dir=$(cd "$dir" && pwd)
if [ -e "$dir/map.osm.pbf" ]; then
  echo "Choose an empty OSRM_DATA_DIR to avoid replacing existing data" >&2
  exit 1
fi
cp "${1:?Supply a local .osm.pbf file}" "$dir/map.osm.pbf"
run() {
  docker run --rm --network none --user "$(id -u):$(id -g)" -v "$dir:/data" osrm/osrm-backend:v5.25.0 "$@"
}
run osrm-extract -t 2 -p /opt/car.lua /data/map.osm.pbf
run osrm-partition -t 2 /data/map.osrm
run osrm-customize -t 2 /data/map.osrm
