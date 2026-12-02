"""Image build step: write upstream's shipped grinder binary and its sha256.

usage: shipped_grinder.py PQB_CHECKOUT RUNTIME_IMAGE OUT_DIR

The binary is taken only through `pqb.grinderbin.shipped`, which accepts it when the grinder
sources of the checkout have the digest upstream pinned and the binary has the sha256 upstream
pinned for them. Anything else fails the build.
"""
import os
import sys

from pqb import fleet, grinderbin


def main(checkout, image, out):
    if image != grinderbin.DEFAULT_IMAGE:
        raise SystemExit('the runtime image is %s; upstream runs this grinder in %s'
                         % (image, grinderbin.DEFAULT_IMAGE))
    grinder = os.path.join(checkout, 'grinder')
    binary = grinderbin.shipped(fleet.grinder_sources(grinder), grinder,
                                grinderbin.cuda_text(image))
    if binary is None:
        raise SystemExit('upstream ships no grinder binary for these sources and %s' % image)
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, 'grind'), 'wb') as f:
        f.write(binary.data)
    os.chmod(os.path.join(out, 'grind'), 0o555)
    with open(os.path.join(out, 'grind.sha256'), 'w') as f:
        f.write(binary.sha256 + '\n')
    print('%s: sha256 %s, %d bytes' % (binary.origin, binary.sha256, len(binary.data)))


if __name__ == '__main__':
    main(*sys.argv[1:])
