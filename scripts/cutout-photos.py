"""Cut a car photo out of its background, so it sits cleanly on the trip card (no box around the car).

    pip install "rembg[cpu]" pillow
    python scripts/cutout-photos.py photo.jpg out.webp            # one photo
    python scripts/cutout-photos.py --trim a.webp b.webp ...      # trim cut-outs to the standard framing, in place

Uses rembg (open source, model "isnet-general-use", downloaded from GitHub on first run). Look at every result:
thin parts (aerials, mirrors) and shadows can be cut wrongly. The standard framing is 960 x 600 with the car
centred, 4 % margin left and right, standing on the bottom 4 %. Upload the result in the staff console.
"""
import sys
from PIL import Image

W, H, M = 960, 600, 0.04

def frame(im, box=None):
    """Trim to the car (or to box) and place it on a transparent 960 x 600 canvas."""
    im = im.convert('RGBA')
    box = box or im.getchannel('A').point(lambda a: 255 if a > 24 else 0).getbbox()
    car = im.crop(box)
    s = min(W * (1 - 2 * M) / car.width, H * (1 - 2 * M) / car.height)
    car = car.resize((round(car.width * s), round(car.height * s)), Image.LANCZOS)
    out = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    out.paste(car, ((W - car.width) // 2, round(H * (1 - M)) - car.height), car)
    return out

def save(im, path):
    im.save(path, 'WEBP', quality=86, method=6) if path.endswith('.webp') else im.save(path)

if __name__ == '__main__':
    a = sys.argv[1:]
    if not a:
        sys.exit(__doc__)
    if a[0] == '--trim':
        for p in a[1:]:
            save(frame(Image.open(p)), p)
    else:
        from rembg import remove, new_session
        cut = remove(Image.open(a[0]).convert('RGB'), session=new_session('isnet-general-use'), post_process_mask=True)
        save(frame(cut), a[1])
