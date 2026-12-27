"""Original tiny PDF fixture."""
from pathlib import Path
out=Path('apps/web/public/samples');out.mkdir(parents=True,exist_ok=True)
# Minimal PDF with a real outline, two text-selectable pages and standard fonts.
objects=[]
def add(s):objects.append(s.encode('ascii') if isinstance(s,str) else s);return len(objects)
add('<< /Type /Catalog /Pages 2 0 R /Outlines 8 0 R >>');add('<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>')
for page,title,lines in [(1,'Reading with a question',['A short sample paper for NeoRead','1. Start with a question','Before reading, describe the question you want to answer.','Use the outline to inspect the structure of the argument.','Select a sentence to save a highlight or ask for an explanation.','','A claim is not the same as evidence.','Record the assumptions that connect evidence to conclusions.','Return to the original text when an interpretation is uncertain.']), (2,'Evidence and interpretation',['2. Keep useful notes','Separate quotations, interpretations, and open questions.','Preserve the source location so each note can be checked.','A bookmark records where you want to return.','','This sample contains selectable text and a PDF outline.','It is original test content, not a published research paper.'])]:
 pnum=3 if page==1 else 5;cnum=pnum+1
 add(f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 7 0 R >> >> /Contents {cnum} 0 R >>')
 content='BT /F1 23 Tf 60 755 Td ('+title+') Tj /F1 11 Tf 0 -42 Td '
 for line in lines:content+='('+line+') Tj 0 -27 Td '
 content+=f'0 -65 Td (NeoRead / Sample document / {page}) Tj ET'
 add(f'<< /Length {len(content)} >>\nstream\n{content}\nendstream')
add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');add('<< /Type /Outlines /First 9 0 R /Last 10 0 R /Count 2 >>');add('<< /Title (1. Start with a question) /Parent 8 0 R /Next 10 0 R /Dest [3 0 R /Fit] >>');add('<< /Title (2. Keep useful notes) /Parent 8 0 R /Prev 9 0 R /Dest [5 0 R /Fit] >>')
pdf=b'%PDF-1.4\n';offsets=[0]
for i,obj in enumerate(objects,1):offsets.append(len(pdf));pdf+=f'{i} 0 obj\n'.encode()+obj+b'\nendobj\n'
xref=len(pdf);pdf+=f'xref\n0 {len(objects)+1}\n0000000000 65535 f \n'.encode()+b''.join(f'{o:010} 00000 n \n'.encode() for o in offsets[1:]);pdf+=f'trailer\n<< /Size {len(objects)+1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF'.encode();(out/'reading-notes.pdf').write_bytes(pdf)
