//! Only synchronous journal borrows and owned values cross this boundary.
//! JS callbacks are dispatched on the owning Node environment's event loop.
use crate::NativeJournal;
use lexora_buddy_agent::{Conversation, Engine, Frame, Run};
use napi::{
    Error, Result, Status,
    bindgen_prelude::{Buffer, Either},
    threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use serde_json::Value;

const MAX_PAYLOAD: usize = 128 * 1024 * 1024;

type Wire = Either<String, Buffer>;
type Notify = ThreadsafeFunction<Wire, (), Wire, Status, false>;

fn receiver(receive: Notify) -> impl Fn(Frame) -> std::result::Result<(), String> {
    move |frame| {
        let payload = match frame {
            Frame::Control(json) => Either::A(json),
            Frame::Deltas(bytes) => Either::B(Buffer::from(bytes)),
        };
        match receive.call(payload, ThreadsafeFunctionCallMode::NonBlocking) {
            Status::Ok => Ok(()),
            status => Err(format!("Buddy callback unavailable: {status}")),
        }
    }
}

fn check_input(input: &str) -> Result<()> {
    if input.len() >= MAX_PAYLOAD {
        return Err(Error::from_reason("Buddy native request exceeds 128 MiB"));
    }
    Ok(())
}

#[napi]
pub struct NativeEngine(Engine);

#[napi]
impl NativeEngine {
    #[napi(constructor)]
    pub fn new() -> Result<Self> {
        Engine::new().map(Self).map_err(Error::from_reason)
    }

    #[napi]
    pub fn seed(&self, key: String, journal: &NativeJournal, bytes: u32) -> Result<u32> {
        let session = journal.session_ref()?;
        self.0
            .seed(key, session.journal(), bytes as usize)
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn release(&self, key: String) {
        self.0.release(&key);
    }

    #[napi]
    pub fn open_conversation(&self, previous: Option<String>) -> Option<NativeConversation> {
        self.0
            .open_conversation(previous.as_deref())
            .map(NativeConversation)
    }

    #[napi]
    pub fn start(&self, operation: String, input: String, receive: Notify) -> Result<NativeRun> {
        check_input(&input)?;
        Ok(NativeRun(self.0.start(operation, input, receiver(receive))))
    }
}

#[napi]
pub struct NativeConversation(Conversation);

#[napi]
impl NativeConversation {
    #[napi]
    pub fn begin(&self, input: String) -> Result<String> {
        check_input(&input).inspect_err(|_| self.0.close())?;
        self.0
            .begin(&input)
            .map(|v| v.to_string())
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn start(&self, input: String, receive: Notify) -> Result<NativeRun> {
        check_input(&input).inspect_err(|_| self.0.close())?;
        self.0
            .start(input, receiver(receive))
            .map(NativeRun)
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn close(&self) {
        self.0.close();
    }
}

#[napi]
pub struct NativeRun(Run);

#[napi]
impl NativeRun {
    #[napi]
    pub fn cancel(&self) {
        self.0.cancel();
    }

    #[napi]
    pub fn interrupt(&self) {
        self.0.interrupt();
    }

    #[napi]
    pub fn disconnect(&self) {
        self.0.disconnect();
    }

    #[napi]
    pub fn reply(&self, call: u32, data: String, error: Option<String>) {
        let reply = match (error, data.as_str()) {
            (Some(reason), _) => Err(reason),
            (_, "null") => Ok(Value::Null),
            _ if data.len() >= MAX_PAYLOAD => Err("Buddy native reply exceeds 128 MiB".into()),
            _ => serde_json::from_str(&data).map_err(|e| e.to_string()),
        };
        self.0.reply(call, reply);
    }
}

#[napi]
pub struct NativeArguments(lexora_buddy_agent::ArgumentValidator);

#[napi]
impl NativeArguments {
    #[napi(constructor)]
    pub fn new(schema: String) -> Result<Self> {
        let schema =
            serde_json::from_str(&schema).map_err(|e| Error::from_reason(e.to_string()))?;
        lexora_buddy_agent::ArgumentValidator::new(schema)
            .map(Self)
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn validate(&self, name: String, args: String) -> Result<String> {
        let input = serde_json::from_str(&args).map_err(|e| Error::from_reason(e.to_string()))?;
        let output = self.0.validate(&name, input).map_err(Error::from_reason)?;
        Ok(output.to_string())
    }
}
