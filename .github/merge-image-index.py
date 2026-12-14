import hashlib
import json
from pathlib import Path
import re
import shutil
import sys
import tarfile

INDEX = 'application/vnd.oci.image.index.v1+json'
SBOM = 'https://spdx.dev/Document'


def descriptor_blob(directory, descriptor):
    digest = descriptor['digest']
    if not re.fullmatch(r'sha256:[0-9a-f]{64}', digest):
        raise ValueError(f'Unsupported OCI digest {digest}')
    return json.loads((directory / digest.removeprefix('sha256:')).read_bytes())


def unpack_image(archive, blobs, architecture):
    with tarfile.open(archive, 'r:') as source:
        layout = json.load(source.extractfile('index.json'))
        for entry in source.getmembers():
            name = Path(entry.name)
            if name.parent != Path('blobs/sha256'):
                continue
            if not entry.isfile() or not re.fullmatch(r'[0-9a-f]{64}', name.name):
                raise ValueError(f'Unexpected OCI blob {entry.name}')
            path = blobs / name.name
            if not path.exists():
                with source.extractfile(entry) as image_blob, path.open('wb') as output:
                    shutil.copyfileobj(image_blob, output)

    descriptors = layout['manifests']
    if len(descriptors) == 1 and descriptors[0]['mediaType'] == INDEX:
        descriptors = descriptor_blob(blobs, descriptors[0])['manifests']
    images = [item for item in descriptors if item.get('platform', {}).get('os') == 'linux']
    if len(images) != 1 or images[0]['platform']['architecture'] != architecture:
        raise ValueError(f'Expected one linux/{architecture} image in {archive}')
    image = images[0]
    for item in descriptors:
        annotations = item.get('annotations', {})
        if annotations.get('vnd.docker.reference.digest') != image['digest']:
            continue
        layers = descriptor_blob(blobs, item)['layers']
        if any(layer.get('annotations', {}).get('in-toto.io/predicate-type') == SBOM for layer in layers):
            return [image, item]
    raise ValueError(f'Missing SBOM for linux/{architecture} in {archive}')


def merge(amd64, arm64, destination):
    blobs = destination / 'blobs' / 'sha256'
    blobs.mkdir(parents=True)
    descriptors = unpack_image(amd64, blobs, 'amd64') + unpack_image(arm64, blobs, 'arm64')
    index = json.dumps({'schemaVersion': 2, 'mediaType': INDEX, 'manifests': descriptors}, separators=(',', ':')).encode()
    digest = hashlib.sha256(index).hexdigest()
    (blobs / digest).write_bytes(index)
    (destination / 'index.json').write_text(json.dumps({
        'schemaVersion': 2,
        'manifests': [{'mediaType': INDEX, 'digest': f'sha256:{digest}', 'size': len(index)}],
    }))
    (destination / 'oci-layout').write_text('{"imageLayoutVersion":"1.0.0"}')
    print(f'sha256:{digest}')


if __name__ == '__main__':
    merge(*map(Path, sys.argv[1:]))
