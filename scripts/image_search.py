"""Local-file Lens/Yandex adapter. No browser automation, retries or public hosts."""
import argparse
import asyncio
import hashlib
import contextlib
import io
import importlib.metadata
import json
from pathlib import Path
import re
import sys
import time
import uuid
from datetime import datetime, timezone
from urllib.parse import urlparse

ENGINES = ('google_lens', 'yandex')


def image_metadata(image):
    from PIL import Image
    image = Path(image).resolve(strict=True)
    if not image.is_file():
        raise ValueError('Input must be a file')
    data = image.read_bytes()
    with Image.open(image) as opened:
        opened.verify()
    with Image.open(image) as opened:
        width, height, fmt = opened.width, opened.height, opened.format
    if fmt not in ('JPEG', 'PNG', 'WEBP'):
        raise ValueError('Only JPEG, PNG and WEBP supported')
    return {'path': str(image), 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest(),
            'width': width, 'height': height, 'format': fmt,
            'submission': 'original_local_file', 'full_frame_verified': False}


def blocked_response(url, text, status):
    route = urlparse(url).path.lower()
    lower = text.lower()
    if '/sorry/' in route or 'showcaptcha' in route or 'smartcaptcha' in route or 'are you a robot' in lower or 'our systems have detected unusual traffic' in lower:
        return 'blocked_captcha'
    if 'consent.google.' in url or 'before you continue to google' in lower:
        return 'blocked_consent'
    if status == 429:
        return 'blocked_rate_limit'
    if status >= 400:
        return 'http_error'
    return None


def item_dict(item):
    out = {}
    for key in ('url', 'title', 'source', 'content', 'size', 'thumbnail'):
        value = getattr(item, key, None)
        if isinstance(value, str) and value:
            if key == 'thumbnail' and value.startswith('data:'):
                continue
            out[key] = value
    return out


class SearchBlocked(Exception):
    def __init__(self, status):
        self.status = status
        super().__init__(status)


async def search_engine(engine, image, proxy=None, timeout=30):
    from PicImageSearch import GoogleLens, Yandex, Network
    import httpx
    started = time.monotonic()
    trace = []
    output = {'engine': engine, 'status': 'pending', 'result_url': None, 'matches': [], 'http_trace': trace,
              'upload_attempted': False, 'full_frame_verified': False}

    async def inspect_response(response):
        await response.aread()
        content = response.content
        text = response.text
        request = response.request
        entry = {'method': request.method, 'url': str(response.url), 'http_status': response.status_code,
                 'response_bytes': len(content), 'response_sha256': hashlib.sha256(content).hexdigest(),
                 'request_content_type': request.headers.get('content-type'),
                 'request_content_length': request.headers.get('content-length')}
        title = re.search(r'<title[^>]*>(.*?)</title>', text, flags=re.I | re.S)
        entry['page_title'] = re.sub(r'\s+', ' ', title.group(1)).strip()[:300] if title else None
        if response.status_code >= 400:
            entry['error_body_excerpt'] = re.sub(r'<[^>]+>', ' ', text).strip()[:300]
        trace.append(entry)
        output['result_url'] = str(response.url)
        reason = blocked_response(str(response.url), text, response.status_code)
        if reason:
            entry['blocked_reason'] = reason
            raise SearchBlocked(reason)

    try:
        async with Network(proxies=proxy, timeout=timeout) as client:
            client.event_hooks['response'] = [inspect_response]
            api = GoogleLens(client=client, search_type='all') if engine == 'google_lens' else Yandex(client=client)
            output['upload_attempted'] = True
            response = await asyncio.wait_for(api.search(file=Path(image)), timeout=timeout + 5)
            output['result_url'] = str(response.url)
            output['matches'] = [item_dict(item) for item in response.raw]
            output['status'] = 'result_links' if output['matches'] else 'no_results_unverified'
            output['source_confirmation'] = 'unverified_candidates'
    except SearchBlocked as error:
        output['status'] = error.status
        output['error'] = {'type': type(error).__name__, 'message': str(error)}
    except (httpx.TimeoutException, TimeoutError) as error:
        output['status'] = 'network_timeout'
        output['error'] = {'type': type(error).__name__, 'message': str(error)[:800]}
    except httpx.HTTPError as error:
        output['status'] = 'network_error'
        output['error'] = {'type': type(error).__name__, 'message': str(error)[:800]}
    except Exception as error:
        output['status'] = 'parser_error'
        output['error'] = {'type': type(error).__name__, 'message': str(error)[:800]}
    output['elapsed_s'] = round(time.monotonic() - started, 3)
    output['http_responses'] = len(trace)
    return output


def safe_output(root, run, worker):
    for value in (run, worker):
        if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,100}', value) or '..' in value:
            raise ValueError('Invalid run/worker ID')
    root = Path(root).resolve()
    target = root / 'runs' / run / 'workers' / worker
    resolved = target.resolve()
    if not resolved.is_relative_to(root):
        raise ValueError('Output escapes root')
    return resolved


async def execute(args):
    metadata = image_metadata(args.image)
    target = safe_output(args.root, args.run, args.worker)
    library_stdout = io.StringIO()
    with contextlib.redirect_stdout(library_stdout):
        results = await asyncio.gather(*(search_engine(engine, metadata['path'], args.proxy, args.timeout) for engine in args.engine))
    packet = {'schema_version': 1, 'created_at': datetime.now(timezone.utc).isoformat(),
              'library': {'name': 'PicImageSearch', 'version': importlib.metadata.version('PicImageSearch')},
              'sample_role': args.sample_role, 'input': metadata, 'proxy_configured': bool(args.proxy),
              'retry_count': 0, 'library_stdout_excerpt': library_stdout.getvalue()[:800], 'results': results}
    target.mkdir(parents=True, exist_ok=True)
    packet_path = target / f'{metadata["sha256"][:12]}-{uuid.uuid4()}.json'
    with packet_path.open('x', encoding='utf-8') as output:
        json.dump(packet, output, ensure_ascii=False, indent=2)
    summary = {k: packet[k] for k in ('schema_version', 'library', 'sample_role', 'input')}
    summary['packet_path'] = str(packet_path)
    summary['results'] = [{k: result[k] for k in ('engine', 'status', 'elapsed_s', 'result_url', 'http_responses')}
                          | {'match_count': len(result['matches']), 'matches': result['matches'][:args.limit], 'error': result.get('error')}
                          for result in results]
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0 if any(result['status'] == 'result_links' for result in results) else 2


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('image')
    parser.add_argument('--inspect', action='store_true', help='Read local image metadata only; perform no search or upload')
    parser.add_argument('--engine', action='append', choices=ENGINES, default=None)
    parser.add_argument('--proxy', help='Optional HTTP proxy, e.g. http://127.0.0.1:7897')
    parser.add_argument('--timeout', type=float, default=30)
    parser.add_argument('--limit', type=int, default=5)
    parser.add_argument('--root', default=str(Path(__file__).resolve().parents[1]))
    parser.add_argument('--run', default='image-search-2026-10-13')
    parser.add_argument('--worker', default='library')
    parser.add_argument('--sample-role', choices=('connectivity_diagnostic', 'approved_existing_sample'), default='connectivity_diagnostic')
    args = parser.parse_args()
    args.engine = list(dict.fromkeys(args.engine or ENGINES))
    if not 1 <= args.limit <= 20 or not 1 <= args.timeout <= 120:
        parser.error('limit must be 1..20; timeout must be 1..120 seconds')
    try:
        if args.inspect:
            print(json.dumps(image_metadata(Path(args.image)), ensure_ascii=False))
            return 0
        return asyncio.run(execute(args))
    except Exception as error:
        print(json.dumps({'status': 'invalid_input_or_environment', 'error': {'type': type(error).__name__, 'message': str(error)}}), file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
