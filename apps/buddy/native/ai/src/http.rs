use async_trait::async_trait;
use bytes::Bytes;
use futures::stream::BoxStream;
use serde_json::Value;
use std::{collections::BTreeMap, fmt};
use tokio_util::sync::CancellationToken;
use url::Url;

#[derive(Clone)]
pub struct HttpRequest {
    pub url: String,
    pub headers: BTreeMap<String, String>,
    pub body: Value,
}

// URLs may contain signed queries. Never include headers, prompts or query strings in Debug.
impl fmt::Debug for HttpRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HttpRequest")
            .field(
                "host",
                &Url::parse(&self.url)
                    .ok()
                    .and_then(|u| u.host_str().map(str::to_owned)),
            )
            .finish_non_exhaustive()
    }
}

impl HttpRequest {
    pub fn new(url: impl Into<String>, body: Value) -> Self {
        Self {
            url: url.into(),
            body,
            headers: BTreeMap::from([
                ("content-type".into(), "application/json".into()),
                ("accept".into(), "text/event-stream".into()),
            ]),
        }
    }

    pub(crate) fn merge_headers(&mut self, headers: &Value) -> Result<(), String> {
        if let Some(fields) = headers.as_object() {
            for (key, value) in fields {
                let name = key.to_ascii_lowercase();
                if value.is_null() {
                    self.headers.remove(&name);
                } else {
                    self.headers.insert(
                        name,
                        value
                            .as_str()
                            .ok_or("Expected string header value")?
                            .to_owned(),
                    );
                }
            }
        }
        Ok(())
    }

    pub(crate) fn validate(&self) -> Result<(), String> {
        let url = Url::parse(&self.url).map_err(|_| "Invalid model endpoint URL")?;
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
        {
            return Err(
                "Expected HTTP(S) endpoint without embedded credentials or fragment".into(),
            );
        }
        for (k, v) in &self.headers {
            if k.is_empty()
                || !k
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_~|".contains(&b))
                || v.bytes().any(|c| c.is_ascii_control() && c != b'\t')
                || matches!(
                    k.as_str(),
                    "host" | "content-length" | "transfer-encoding" | "connection"
                )
            {
                return Err("Invalid model request header".into());
            }
        }
        Ok(())
    }
}

pub struct HttpResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: BoxStream<'static, Result<Bytes, String>>,
}

/// The host can inject a connection pool, cloud request signer, or offline fixture.
/// An implementation must not buffer a full successful response before returning.
#[async_trait]
pub trait Transport: Send + Sync {
    async fn post(
        &self,
        request: HttpRequest,
        signal: CancellationToken,
    ) -> Result<HttpResponse, String>;
}

#[cfg(feature = "http")]
#[derive(Clone)]
pub struct HttpClient(reqwest::Client);

#[cfg(feature = "http")]
impl HttpClient {
    /// Reuse this client across turns. A streamed POST must never silently replay.
    pub fn new() -> Result<Self, String> {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .build()
            .map(Self)
            .map_err(|e| e.without_url().to_string())
    }

    pub fn from_client(client: reqwest::Client) -> Self {
        Self(client)
    }
}

// Keep the transport category used by Buddy's retry and failure policies.
// Never copy the URL, header values or a provider-controlled body into it.
#[cfg(feature = "http")]
fn transport_error(error: reqwest::Error) -> String {
    use std::{error::Error, io::ErrorKind};
    if error.is_timeout() {
        return "Provider request timed out (ETIMEDOUT)".into();
    }
    let mut source = error.source();
    while let Some(cause) = source {
        if let Some(io) = cause.downcast_ref::<std::io::Error>() {
            match io.kind() {
                ErrorKind::ConnectionRefused => {
                    return "Provider network error (ECONNREFUSED)".into();
                }
                ErrorKind::ConnectionReset
                | ErrorKind::ConnectionAborted
                | ErrorKind::BrokenPipe
                | ErrorKind::UnexpectedEof => {
                    return "Provider connection lost (ECONNRESET)".into();
                }
                ErrorKind::TimedOut => return "Provider request timed out (ETIMEDOUT)".into(),
                _ => {}
            }
        }
        source = cause.source();
    }
    if error.is_body() || error.is_decode() {
        "Provider stream was interrupted".into()
    } else if error.is_connect() || error.is_request() {
        "Provider network error".into()
    } else {
        error.without_url().to_string()
    }
}

#[cfg(feature = "http")]
#[async_trait]
impl Transport for HttpClient {
    async fn post(
        &self,
        req: HttpRequest,
        signal: CancellationToken,
    ) -> Result<HttpResponse, String> {
        self.post_checked(req, signal, |_, _| Ok(())).await
    }
}

#[cfg(feature = "http")]
impl HttpClient {
    /// Check the exact encoded request before sending any bytes. A host
    /// enforcing payload limits need not build another JSON buffer.
    pub async fn post_checked(
        &self,
        req: HttpRequest,
        signal: CancellationToken,
        check: impl FnOnce(&Value, usize) -> Result<(), String> + Send,
    ) -> Result<HttpResponse, String> {
        use futures::StreamExt;
        let bytes = serde_json::to_vec(&req.body).map_err(|e| e.to_string())?;
        check(&req.body, bytes.len())?;
        // Only the wire bytes are needed while waiting for response headers.
        drop(req.body);
        let mut builder = self.0.post(&req.url);
        if !req
            .headers
            .keys()
            .any(|name| name.eq_ignore_ascii_case("content-type"))
        {
            builder = builder.header("content-type", "application/json");
        }
        for (key, value) in req.headers {
            builder = builder.header(key, value);
        }
        let response = tokio::select! {
            biased;
            _ = signal.cancelled() => return Err("Request aborted".into()),
            response = builder.body(bytes).send() => response.map_err(transport_error)?,
        };
        Ok(HttpResponse {
            status: response.status().as_u16(),
            headers: response
                .headers()
                .iter()
                .filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_owned())))
                .collect(),
            body: response
                .bytes_stream()
                .map(|r| r.map_err(transport_error))
                .boxed(),
        })
    }
}
