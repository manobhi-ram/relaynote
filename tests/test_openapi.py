def test_health_endpoint(client) -> None:
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_openapi_documents_bearer_authentication(client) -> None:
    schema = client.get("/openapi.json").json()

    assert schema["info"]["title"] == "RelayNote API"
    security_scheme = schema["components"]["securitySchemes"]["OAuth2PasswordBearer"]
    assert security_scheme["flows"]["password"]["tokenUrl"] == "/api/v1/auth/login"
    assert schema["paths"]["/api/v1/notes"]["get"]["security"]
