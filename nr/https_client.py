import ssl
import urllib.request

import certifi


def verified_context() -> ssl.SSLContext:
    context = ssl.create_default_context()
    context.load_verify_locations(cafile=certifi.where())
    return context


def urlopen(request, *, timeout):
    return urllib.request.urlopen(request, timeout=timeout, context=verified_context())
