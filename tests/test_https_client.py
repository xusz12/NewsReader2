import json
import socket
import ssl
import threading
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import URLError

import pytest

import news_classification
import trading_calendar
import https_client
from nr import article_fetch
from test_news_classification import response as classification_response


def certificate(tmp_path, name, hosts):
    x509 = pytest.importorskip("cryptography.x509", reason="TLS fixture needs certificate generation")
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    key = ec.generate_private_key(ec.SECP256R1())
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    now = datetime.now(timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(subject).issuer_name(subject).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(days=1))
            .not_valid_after(now + timedelta(days=1))
            .add_extension(x509.SubjectAlternativeName([x509.DNSName(host) for host in hosts]), critical=False)
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
            .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
            .add_extension(x509.KeyUsage(True, False, False, False, False, True, True, False, False), critical=True)
            .sign(key, hashes.SHA256()))
    pem = tmp_path / (name + ".pem")
    pem.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    private = tmp_path / (name + ".key")
    private.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                          serialization.NoEncryption()))
    return pem, private


@pytest.fixture
def https_services(tmp_path, monkeypatch):
    hosts = ["pbs.twimg.com", "www.sse.com.cn", "classification.test"]
    trusted, key = certificate(tmp_path, "fixture", hosts)
    other, _ = certificate(tmp_path, "unrelated", ["other.test"])
    monkeypatch.setenv("no_proxy", "*")
    monkeypatch.setitem(news_classification.model_apis.API_PROVIDERS["jev"], "test_url", "https://classification.test/classify")

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "image/png" if self.path.startswith("/media/") else "text/html")
            self.end_headers()
            self.wfile.write(b"test data")

        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps(classification_response()).encode())

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(trusted, key)
        server.socket = context.wrap_socket(server.socket, server_side=True)
        create_connection = socket.create_connection

        def connect(address, *args, **kwargs):
            assert address[0] in hosts
            return create_connection(server.server_address, *args, **kwargs)

        monkeypatch.setattr(socket, "create_connection", connect)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05})
        thread.start()
        try:
            yield trusted, other
        finally:
            server.shutdown()
            thread.join()


@pytest.mark.parametrize("trust", ["configured", "bundle", "untrusted"])
def test_x_images_classification_and_calendar_verify_https(https_services, tmp_path, monkeypatch, trust):
    trusted, other = https_services
    monkeypatch.setenv("SSL_CERT_FILE", str(trusted if trust == "configured" else other))
    monkeypatch.setattr(https_client.certifi, "where", lambda: str(trusted if trust == "bundle" else other))
    dest = tmp_path / "image.png"
    ok, info, size = article_fetch._download_media_file("https://pbs.twimg.com/media/fixture.png", dest)
    official = "https://www.sse.com.cn/disclosure/fixture"

    if trust == "untrusted":
        assert not ok and "CERTIFICATE_VERIFY_FAILED" in info and size == 0 and not dest.exists()
        with pytest.raises(URLError) as error:
            trading_calendar.fetch_page(official)
        assert isinstance(error.value.reason, ssl.SSLCertVerificationError)
        with pytest.raises(news_classification.ClassificationError, match="network_error"):
            news_classification.classify("title", "fixture-key", "fixture")
    else:
        assert ok and info == "image/png" and dest.read_bytes() == b"test data" and size == 9
        assert trading_calendar.fetch_page(official) == "test data"
        assert news_classification.classify("title", "fixture-key", "fixture")["category"] == "ai"
