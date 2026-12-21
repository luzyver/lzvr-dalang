"""Generate synthetic files in the supplied disposable test directory."""

import os, sys, zipfile, wave, math, struct, datetime
from pathlib import Path
from PIL import Image, ImageDraw
from docx import Document
from docx.shared import Inches
from pptx import Presentation
from pptx.util import Inches as inch, Pt
from pptx.dml.color import RGBColor
from reportlab.pdfgen import canvas
from reportlab.lib.pdfencrypt import StandardEncryption
import openpyxl, xlwt
from openpyxl.styles import PatternFill

os.chdir(sys.argv[1])
names = ["Bandung", "Malang", "Makassar", "Medan"]
image = Image.new("RGB", (780, 310), "#e8f0fe")
d = ImageDraw.Draw(image)
for i, n in enumerate(names):
    y = 24 + i * 72
    d.rounded_rectangle((190, y, 420 + i * 105, y + 41), 7, fill="#245b90")
    d.text((26, y + 5), n, fill="#173957", font_size=23)
image.save("cabang.png")
for name in ["ringkasan.pdf", "pv-locked.pdf"]:
    c = canvas.Canvas(
        name, encrypt=StandardEncryption("demo") if "locked" in name else None
    )
    for i, n in enumerate(names):
        c.setFillColorRGB(0.09, 0.22, 0.34)
        c.setFont("Helvetica-Bold", 26)
        c.drawString(42, 755, "Koperasi Awan  /  " + n)
        c.setFont("Helvetica", 14)
        c.drawString(
            42, 715, "Laporan cabang  |  Data simulasi  |  " + str(i + 1) + " / 4"
        )
        c.drawImage("cabang.png", 42, 455, width=504, height=200)
        c.drawString(
            42, 405, "Jumlah pesanan di " + n + " mencapai " + str(220 + 100 * i) + "."
        )
        c.showPage()
    c.save()
c = canvas.Canvas("mixed.pdf")
for w, h in [(480, 640), (4000, 3500), (480, 640)]:
    c.setPageSize((w, h))
    c.drawString(30, h - 50, f"Koperasi Awan / {w} x {h}")
    c.showPage()
c.save()
doc = Document()
doc.add_heading("Koperasi Awan", 0)
doc.add_heading("Ringkasan tahunan", 1)
p = doc.add_paragraph("Data fiktif untuk ")
p.add_run("empat cabang").bold = True
doc.add_picture("cabang.png", width=Inches(5))
t = doc.add_table(rows=0, cols=2)
t.style = "Table Grid"
for i, n in enumerate(names):
    a, b = t.add_row().cells
    a.text = n
    b.text = str(220 + i * 100)
doc.add_paragraph("Periksa jumlah pesanan.", style="List Number")
doc.add_paragraph("Bandingkan antarwilayah.", style="List Number")
doc.add_page_break()
doc.add_heading("Catatan", 1)
doc.add_paragraph("Seluruh angka dalam dokumen ini bersifat fiktif.")
doc.save("laporan.docx")
prs = Presentation()
for i, title in enumerate(
    ["Kinerja cabang", "Target tahun depan", "Langkah berikutnya"]
):
    s = prs.slides.add_slide(prs.slide_layouts[6])
    for y, label, size in [
        (0.6, "KOPERASI AWAN    /    0" + str(i + 1), 14),
        (1.2, title, 36),
        (
            2.15,
            ["Pesanan per wilayah", "Pertumbuhan 12%", "Tinjauan setiap bulan"][i],
            20,
        ),
    ]:
        box = s.shapes.add_textbox(inch(0.7), inch(y), inch(9), inch(0.72))
        p = box.text_frame.paragraphs[0]
        p.text = label
        p.font.size = Pt(size)
        p.font.bold = size > 22
        p.font.color.rgb = RGBColor.from_string("173957")
    s.shapes.add_picture("cabang.png", inch(0.8), inch(3), width=inch(8.4))
prs.save("presentasi.pptx")
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Cabang"
ws.merge_cells("A1:C1")
ws["A1"] = "Koperasi Awan"
ws["A1"].fill = PatternFill("solid", fgColor="9ACDF4")
ws.append(["Kota", "Tanggal", "Nilai"])
for i, n in enumerate(names):
    ws.append([n, datetime.date(2026, 12, 1 + i), 1250000 + i * 32000])
    ws["C" + str(3 + i)].number_format = '"Rp" #,##0'
wb.create_sheet("Target").append(["Pertumbuhan", "12%"])
wb.save("cabang.xlsx")
ws["A200001"] = "Beyond preview limit"
ws.sheet_state = "hidden"
wb.save("oversized.xlsx")
old = xlwt.Workbook()
s = old.add_sheet("Penjualan")
for i, n in enumerate(names):
    s.write(i, 0, n)
    s.write(i, 1, 220 + i * 100)
old.save("lama.xls")
for sep, ext in [(";", "csv"), ("\t", "tsv")]:
    Path("pesanan." + ext).write_text(
        sep.join(["Nomor", "Kota", "Jumlah"])
        + "\n"
        + "".join(
            sep.join([str(i + 1), n, str(100 + i % 27)]) + "\n"
            for i, n in enumerate(names * (2500 if ext == "csv" else 5))
        )
    )
Path("catatan.md").write_text(
    "# Koperasi Awan\n\n> Data simulasi\n\n| Cabang | Pesanan |\n|---|---|\n| Bandung | 220 |\n| Malang | 320 |\n\n- Rekap per kota\n- Evaluasi target\n\n```js\nconst total = 220 + 320;\n```\n"
)
Path("contoh.json").write_text('{"cabang":"Bandung","pesanan":[220,320],"aktif":true}')
Path("baca.txt").write_text(
    "Koperasi Awan\nCatatan pengiriman fiktif\nBandung dan Malang"
)
Path("rekap.py").write_text(
    "def total(pesanan):\n    return sum(pesanan)\n\nprint(total([220, 320]))\n"
)
with wave.open("nada.wav", "wb") as w:
    w.setparams((1, 2, 16000, 0, "NONE", ""))
    w.writeframes(
        b"".join(
            struct.pack(
                "<h",
                int(3000 * math.sin(2 * math.pi * (330 + i // 8000 * 55) * i / 16000)),
            )
            for i in range(48000)
        )
    )
with zipfile.ZipFile("contoh.zip", "w", zipfile.ZIP_DEFLATED) as z:
    for p in [
        "laporan.docx",
        "ringkasan.pdf",
        "cabang.xlsx",
        "presentasi.pptx",
        "pesanan.csv",
        "catatan.md",
        "baca.txt",
        "contoh.json",
        "rekap.py",
        "cabang.png",
        "nada.wav",
        "lama.xls",
        "pesanan.tsv",
    ]:
        z.write(p, ("Dokumen/" if p.endswith(("docx", "pdf", "pptx")) else "Data/") + p)
