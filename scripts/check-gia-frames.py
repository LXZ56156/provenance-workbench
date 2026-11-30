import json
payload = json.load(open('research/items/TW-0007/image-text-candidates.json', encoding='utf-8'))
for lead in payload.get('external_leads') or []:
    if any('Gia' in p or 'Sera' in p for p in lead.get('performers') or []):
        print("Title:", lead.get('title'))
        print("  Performers:", lead.get('performers'))
        for s in lead.get('sources') or []:
            print("  Source:", s.get('frame_path'), s.get('frame_sha256')[:8] if s.get('frame_sha256') else '')
