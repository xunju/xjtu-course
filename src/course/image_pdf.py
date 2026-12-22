"""Image-only PDFs: hold compressed streams, not every decoded RGB page."""
from io import BytesIO
from pathlib import Path

from PIL import Image
from pypdf import PdfReader, PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject, NumberObject


def _rgb_jpeg(path):
    with Image.open(path) as source:
        # Decoding one page at a time also catches truncated JPEGs that pass
        # Pillow's header-only verify(). Never wrap PNG/CMYK data as RGB JPEG.
        source.load()
        if source.format == 'JPEG' and source.mode == 'RGB':
            return source.size, path.read_bytes()
        buffer = BytesIO()
        source.convert('RGB').save(buffer, format='JPEG', quality=95)
        return source.size, buffer.getvalue()


def write_image_pdf(images: list[Path], output: Path):
    """Preserve JPEG bytes and page order; replace an existing PDF only on success."""
    if not images:
        raise RuntimeError('no candidate pages to export')
    writer = PdfWriter()
    temporary = output.with_suffix('.pdf.tmp')
    try:
        for path in images:
            (width, height), content = _rgb_jpeg(path)
            page = writer.add_blank_page(width=width, height=height)
            picture = DecodedStreamObject()
            picture.set_data(content)
            picture.update({
                NameObject('/Type'): NameObject('/XObject'),
                NameObject('/Subtype'): NameObject('/Image'),
                NameObject('/Width'): NumberObject(width),
                NameObject('/Height'): NumberObject(height),
                NameObject('/ColorSpace'): NameObject('/DeviceRGB'),
                NameObject('/BitsPerComponent'): NumberObject(8),
                NameObject('/Filter'): NameObject('/DCTDecode'),
            })
            resources = DictionaryObject({NameObject('/Image'): writer._add_object(picture)})
            page[NameObject('/Resources')] = DictionaryObject({NameObject('/XObject'): resources})
            stream = DecodedStreamObject()
            stream.set_data(f'q {width} 0 0 {height} 0 0 cm /Image Do Q'.encode('ascii'))
            page[NameObject('/Contents')] = writer._add_object(stream)
        with temporary.open('wb') as target:
            writer.write(target)
        with temporary.open('rb') as source:
            if len(PdfReader(source).pages) != len(images):
                raise RuntimeError('written PDF page count does not match the candidates')
        temporary.replace(output)
    finally:
        writer.close()
        temporary.unlink(missing_ok=True)
