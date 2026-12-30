"""Bounded WebP encoder. The parent supplies bytes, never paths."""
import os
import struct
import sys

os.environ['OPENCV_IO_MAX_IMAGE_PIXELS'] = '16777216'
os.environ['OPENCV_IO_MAX_IMAGE_WIDTH'] = '8192'
os.environ['OPENCV_IO_MAX_IMAGE_HEIGHT'] = '8192'
import cv2
import numpy as np

cv2.setNumThreads(1)


DECODE_FLAGS = {
    1: cv2.IMREAD_COLOR,
    2: cv2.IMREAD_REDUCED_COLOR_2,
    4: cv2.IMREAD_REDUCED_COLOR_4,
}


def encode(data, edge, factor):
    image = cv2.imdecode(np.frombuffer(data, np.uint8), DECODE_FLAGS[factor])
    if image is None:
        return b''
    height, width = image.shape[:2]
    if max(height, width) <= edge:
        return b''
    scale = edge / max(height, width)
    size = (max(1, round(width * scale)), max(1, round(height * scale)))
    thumb = cv2.resize(image, size, interpolation=cv2.INTER_AREA)
    ok, webp = cv2.imencode('.webp', thumb, [cv2.IMWRITE_WEBP_QUALITY, 85])
    if not ok or webp.size >= len(data) or webp.size > 512 * 1024:
        return b''
    return webp.tobytes()


def read_image(stream, header, budget=8 * 1024 * 1024):
    length, edge, factor = struct.unpack('>IIB', header)
    if factor not in (1, 2, 4) or not 0 < length <= budget or edge not in (480, 960):
        raise ValueError('invalid preview request')
    data = stream.read(length)
    if len(data) != length:
        raise ValueError('incomplete preview')
    return data, edge, factor


def frame(job):
    try:
        result = encode(*job)
    except (ValueError, cv2.error):
        result = b''
    return struct.pack('>I', len(result)) + result


def main():
    stream = sys.stdin.buffer
    pool = None
    while header := stream.read(9):
        # A zero length marks a pair of ordinary non-empty requests.
        if header == bytes(9):
            first = read_image(stream, stream.read(9))
            second = read_image(stream, stream.read(9), 8 * 1024 * 1024 - len(first[0]))
            if pool is None:
                from concurrent.futures import ThreadPoolExecutor
                pool = ThreadPoolExecutor(max_workers=1)
            left = pool.submit(frame, first)
            right = frame(second)
            sys.stdout.buffer.write(left.result())
            sys.stdout.buffer.write(right)
            del first, second, left, right
        else:
            sys.stdout.buffer.write(frame(read_image(stream, header)))
        sys.stdout.buffer.flush()


if __name__ == '__main__':
    main()
