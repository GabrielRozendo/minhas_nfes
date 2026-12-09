#!/usr/bin/env bash
set -euo pipefail


NAME="minhas_nfes"
REGISTRY="registry.16011986.xyz"
# REGISTRY="registry.rozendo.dev"

if ! docker buildx inspect "$NAME" >/dev/null 2>&1; then
  docker buildx create --name "$NAME" --driver docker-container
fi

IMAGE="$REGISTRY/$NAME:latest"
CACHE_REF="$REGISTRY/$NAME:buildcache"

#--cache-to "type=registry,ref=${CACHE_REF},mode=max" \

docker buildx build \
  --builder $NAME \
  --platform linux/amd64 \
  --cache-from "type=registry,ref=${CACHE_REF}" \
  --provenance=false \
  --sbom=false \
  -t "${IMAGE}" \
  --push \
  .

docker buildx stop $NAME

# docker buildx rm $NAME
# docker builder prune -f
