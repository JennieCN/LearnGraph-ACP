"""HTTP API tests for safe ZIP extraction and CJK archive directory preview."""

from __future__ import annotations

from app.services.zip_archive import ENCRYPTED_ZIP_MESSAGE
from tests.test_zip_archive import _build_study_revision_zip, _make_encrypted_flag_zip


def test_http_extract_and_cjk_archive_preview(client, register_user, auth_headers) -> None:
    """REST POST /api/v1/files/{id}/extract and GET /api/v1/files/{id}/archive CJK decoding."""
    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)

    zip_bytes = _build_study_revision_zip(include_exe=False)
    upload = client.post(
        "/api/v1/files",
        headers=headers,
        files={"file": ("复习大礼包.zip", zip_bytes, "application/zip")},
    )
    assert upload.status_code == 201, upload.text
    file_id = upload.json()["id"]

    # GET /archive decodes GBK & Big5 Chinese filenames cleanly (no mojibake)
    preview = client.get(f"/api/v1/files/{file_id}/archive", headers=headers)
    assert preview.status_code == 200, preview.text
    preview_paths = [entry["path"] for entry in preview.json()["entries"]]
    assert "第2章/真题解答.txt" in preview_paths
    assert "功課/摘要.txt" in preview_paths

    # POST /extract unpacks safely into workspace library without Docker
    extracted = client.post(
        f"/api/v1/files/{file_id}/extract",
        headers=headers,
        json={"folder_name": "密码学复习"},
    )
    assert extracted.status_code == 200, extracted.text
    body = extracted.json()
    assert body["ok"] is True
    assert body["extracted_count"] == 6
    assert body["folder_path"] == "密码学复习"

    # Encrypted ZIP returns 422 with clear Chinese message
    enc_upload = client.post(
        "/api/v1/files",
        headers=headers,
        files={"file": ("encrypted.zip", _make_encrypted_flag_zip(), "application/zip")},
    )
    assert enc_upload.status_code == 201, enc_upload.text
    enc_extract = client.post(
        f"/api/v1/files/{enc_upload.json()['id']}/extract",
        headers=headers,
    )
    assert enc_extract.status_code == 422
    assert ENCRYPTED_ZIP_MESSAGE in enc_extract.text
