//! `#[slop::function]` — declare a Rust function once, get its signature
//! metadata and its JSON dispatch generated from that one declaration.
//!
//! ```ignore
//! use slop_sdk as slop;
//!
//! #[slop::function(description = "Add two numbers")]
//! fn add(a: i64, b: i64) -> i64 { a + b }
//! // generates:
//! //   pub const ADD_SLOP_DEF: slop_sdk::FunctionDef = ...;  // name/params
//! //   fn add_slop_dispatch(params: &Json) -> Result<Json, String> { ... }
//! ```
//!
//! On a method the generated const/dispatch are associated items, so state
//! stays in `self`:
//!
//! ```ignore
//! impl Counter {
//!     #[slop::function(name = "counter_add", description = "Add amount")]
//!     fn add(&mut self, amount: i64) -> Json { /* ... */ }
//! }
//! // Counter::ADD_SLOP_DEF, counter.add_slop_dispatch(params)
//! ```
//!
//! Attribute arguments (both optional): `name = "..."` overrides the
//! exposed name (default: the fn name); `description = "..."` overrides the
//! description (default: first doc-comment line, else empty).
//!
//! Supported parameter types: `i64`, `i32`, `u64`, `u32`, `usize`, `f64`,
//! `bool`, `String`, `&str`, `Json`, and `Option<T>` of those (an
//! `Option<T>` parameter is not required; absent or `null` becomes `None`).
//! Supported returns: `()`, any supported parameter type, `Option<T>`, and
//! `Result<T, String>` of those. Anything else is a compile error naming
//! the supported set — never a silent fallback.
//!
//! Generated code refers to `::slop_sdk`, so the consuming crate must depend
//! on `slop-sdk` under that name (renaming the dependency breaks expansion;
//! known spike limit).

use proc_macro::TokenStream;
use quote::{format_ident, quote};
use syn::parse::{Parse, ParseStream};
use syn::punctuated::Punctuated;
use syn::{
    parse_macro_input, Expr, FnArg, ItemFn, Lit, MetaNameValue, Pat, PathSegment, ReturnType,
    Token, Type,
};

const SUPPORTED: &str =
    "i64, i32, u64, u32, usize, f64, bool, String, &str, Json, Option<T> of those";

#[derive(Default)]
struct Args {
    name: Option<String>,
    description: Option<String>,
}

impl Parse for Args {
    fn parse(input: ParseStream) -> syn::Result<Self> {
        let mut args = Args::default();
        if input.is_empty() {
            return Ok(args);
        }
        let pairs = Punctuated::<MetaNameValue, Token![,]>::parse_terminated(input)?;
        for pair in pairs {
            let key = pair
                .path
                .get_ident()
                .map(|ident| ident.to_string())
                .unwrap_or_default();
            let value = match &pair.value {
                Expr::Lit(lit) => match &lit.lit {
                    Lit::Str(text) => text.value(),
                    _ => {
                        return Err(syn::Error::new_spanned(
                            &pair.value,
                            "slop::function arguments must be string literals",
                        ))
                    }
                },
                _ => {
                    return Err(syn::Error::new_spanned(
                        &pair.value,
                        "slop::function arguments must be string literals",
                    ))
                }
            };
            match key.as_str() {
                "name" => args.name = Some(value),
                "description" => args.description = Some(value),
                other => {
                    return Err(syn::Error::new_spanned(
                        &pair.path,
                        format!(
                            "unknown slop::function argument `{other}`; expected `name` or `description`"
                        ),
                    ))
                }
            }
        }
        Ok(args)
    }
}

fn last_segment(ty: &Type) -> Option<&PathSegment> {
    match ty {
        Type::Path(path) => path.path.segments.last(),
        _ => None,
    }
}

fn segment_name(ty: &Type) -> Option<String> {
    last_segment(ty).map(|segment| segment.ident.to_string())
}

fn generic_arg(ty: &Type) -> Option<&Type> {
    let segment = last_segment(ty)?;
    match &segment.arguments {
        syn::PathArguments::AngleBracketed(args) => args.args.iter().find_map(|arg| match arg {
            syn::GenericArgument::Type(inner) => Some(inner),
            _ => None,
        }),
        _ => None,
    }
}

fn is_str_ref(ty: &Type) -> bool {
    match ty {
        Type::Reference(reference) => segment_name(&reference.elem).as_deref() == Some("str"),
        _ => false,
    }
}

fn is_unit(ty: &Type) -> bool {
    matches!(ty, Type::Tuple(tuple) if tuple.elems.is_empty())
}

/// A scalar type the macro knows how to convert to/from `Json`.
fn is_supported_scalar(ty: &Type) -> bool {
    if is_str_ref(ty) {
        return true;
    }
    matches!(
        segment_name(ty).as_deref(),
        Some("i64" | "i32" | "u64" | "u32" | "usize" | "f64" | "bool" | "String" | "Json")
    )
}

fn doc_description(item: &ItemFn) -> Option<String> {
    for attr in &item.attrs {
        if !attr.path().is_ident("doc") {
            continue;
        }
        if let syn::Meta::NameValue(pair) = &attr.meta {
            if let Expr::Lit(lit) = &pair.value {
                if let Lit::Str(text) = &lit.lit {
                    let line = text.value().trim().to_string();
                    if !line.is_empty() {
                        return Some(line);
                    }
                }
            }
        }
    }
    None
}

struct Param {
    ident: syn::Ident,
    /// Type actually extracted from JSON (`String` for `&str`).
    extract_ty: Type,
    optional: bool,
    str_ref: bool,
}

#[proc_macro_attribute]
pub fn function(attr: TokenStream, item: TokenStream) -> TokenStream {
    let args = parse_macro_input!(attr as Args);
    let item = parse_macro_input!(item as ItemFn);
    match expand(args, item) {
        Ok(tokens) => tokens.into(),
        Err(err) => err.to_compile_error().into(),
    }
}

fn expand(args: Args, item: ItemFn) -> syn::Result<proc_macro2::TokenStream> {
    let sig = &item.sig;
    if sig.asyncness.is_some() || sig.unsafety.is_some() || sig.constness.is_some() {
        return Err(syn::Error::new_spanned(
            sig,
            "slop::function does not support async/unsafe/const fns",
        ));
    }
    if !sig.generics.params.is_empty() {
        return Err(syn::Error::new_spanned(
            &sig.generics,
            "slop::function does not support generic fns",
        ));
    }

    let fn_ident = sig.ident.clone();
    let exposed_name = args.name.unwrap_or_else(|| fn_ident.to_string());
    let description = args
        .description
        .or_else(|| doc_description(&item))
        .unwrap_or_default();
    let vis = &item.vis;

    // Receiver (method) vs free fn.
    let mut receiver: Option<proc_macro2::TokenStream> = None;
    let mut params: Vec<Param> = Vec::new();
    for input in &sig.inputs {
        match input {
            FnArg::Receiver(recv) => {
                receiver = Some(match (&recv.reference, &recv.mutability) {
                    (Some(_), Some(_)) => quote!(&mut self),
                    (Some(_), None) => quote!(&self),
                    (None, Some(_)) => quote!(mut self),
                    (None, None) => quote!(self),
                });
            }
            FnArg::Typed(typed) => {
                let ident = match &*typed.pat {
                    Pat::Ident(pat) if pat.subpat.is_none() => pat.ident.clone(),
                    other => {
                        return Err(syn::Error::new_spanned(
                            other,
                            "slop::function parameters must be plain identifiers",
                        ))
                    }
                };
                let ty = &*typed.ty;
                let (optional, inner) = if segment_name(ty).as_deref() == Some("Option") {
                    match generic_arg(ty) {
                        Some(inner) => (true, inner.clone()),
                        None => return Err(syn::Error::new_spanned(
                            ty,
                            format!(
                                "unsupported slop::function parameter type; supported: {SUPPORTED}"
                            ),
                        )),
                    }
                } else {
                    (false, ty.clone())
                };
                if !is_supported_scalar(&inner) {
                    return Err(syn::Error::new_spanned(
                        ty,
                        format!(
                            "unsupported slop::function parameter type; supported: {SUPPORTED}"
                        ),
                    ));
                }
                let str_ref = is_str_ref(&inner);
                let extract_ty: Type = if str_ref {
                    syn::parse_quote!(::std::string::String)
                } else {
                    inner
                };
                params.push(Param {
                    ident,
                    extract_ty,
                    optional,
                    str_ref,
                });
            }
        }
    }

    // Signature metadata: one ParamDef per parameter, kind from the type.
    let param_defs = params.iter().map(|param| {
        let name = param.ident.to_string();
        let ty = &param.extract_ty;
        let required = !param.optional;
        quote! {
            ::slop_sdk::ParamDef {
                name: #name,
                kind: <#ty as ::slop_sdk::FromJson>::KIND,
                required: #required,
            }
        }
    });
    let const_ident = format_ident!("{}_SLOP_DEF", fn_ident.to_string().to_uppercase());
    let def_const = quote! {
        #[doc = concat!("Signature metadata for `", #exposed_name, "`, generated by `#[slop::function]`.")]
        #vis const #const_ident: ::slop_sdk::FunctionDef = ::slop_sdk::FunctionDef {
            name: #exposed_name,
            description: #description,
            params: &[#(#param_defs),*],
        };
    };

    // Dispatch: extract each parameter from the params object, call, convert.
    let mut extractions = Vec::new();
    let mut call_args = Vec::new();
    for param in &params {
        let ident = &param.ident;
        let name = ident.to_string();
        let ty = &param.extract_ty;
        let temp = format_ident!("__slop_arg_{}", ident);
        if param.optional {
            extractions.push(quote! {
                let #temp: ::std::option::Option<#ty> = match params.get(#name) {
                    ::std::option::Option::None
                    | ::std::option::Option::Some(::slop_sdk::Json::Null) => {
                        ::std::option::Option::None
                    }
                    ::std::option::Option::Some(__value) => ::std::option::Option::Some(
                        <#ty as ::slop_sdk::FromJson>::from_json(__value).ok_or_else(|| {
                            ::std::format!(
                                "invalid param: {} (expected {})",
                                #name,
                                <#ty as ::slop_sdk::FromJson>::KIND
                            )
                        })?,
                    ),
                };
            });
            call_args.push(if param.str_ref {
                quote!(#temp.as_deref())
            } else {
                quote!(#temp)
            });
        } else {
            extractions.push(quote! {
                let #temp: #ty = match params.get(#name) {
                    ::std::option::Option::None => {
                        return ::std::result::Result::Err(::std::format!(
                            "missing required param: {}",
                            #name
                        ));
                    }
                    ::std::option::Option::Some(__value) => {
                        <#ty as ::slop_sdk::FromJson>::from_json(__value).ok_or_else(|| {
                            ::std::format!(
                                "invalid param: {} (expected {})",
                                #name,
                                <#ty as ::slop_sdk::FromJson>::KIND
                            )
                        })?
                    }
                };
            });
            call_args.push(if param.str_ref {
                quote!(&#temp)
            } else {
                quote!(#temp)
            });
        }
    }

    let call = match &receiver {
        Some(_) => quote!(self.#fn_ident(#(#call_args),*)),
        None => quote!(#fn_ident(#(#call_args),*)),
    };

    let body = match &sig.output {
        ReturnType::Default => quote! {
            #call;
            ::std::result::Result::Ok(::slop_sdk::Json::Null)
        },
        ReturnType::Type(_, ty) if is_unit(ty) => quote! {
            #call;
            ::std::result::Result::Ok(::slop_sdk::Json::Null)
        },
        ReturnType::Type(_, ty) if segment_name(ty).as_deref() == Some("Result") => {
            let inner = generic_arg(ty).ok_or_else(|| {
                syn::Error::new_spanned(
                    ty,
                    "slop::function Result return must be Result<T, String>",
                )
            })?;
            if !(is_unit(inner)
                || is_supported_scalar(inner)
                || segment_name(inner).as_deref() == Some("Option"))
            {
                return Err(syn::Error::new_spanned(
                    ty,
                    format!("unsupported slop::function return type; supported: (), {SUPPORTED}, Result<T, String> of those"),
                ));
            }
            quote! {
                let __result = #call?;
                ::std::result::Result::Ok(::slop_sdk::IntoJson::into_json(__result))
            }
        }
        ReturnType::Type(_, ty) => {
            if !(is_supported_scalar(ty) || segment_name(ty).as_deref() == Some("Option")) {
                return Err(syn::Error::new_spanned(
                    ty,
                    format!("unsupported slop::function return type; supported: (), {SUPPORTED}, Result<T, String> of those"),
                ));
            }
            quote! {
                ::std::result::Result::Ok(::slop_sdk::IntoJson::into_json(#call))
            }
        }
    };

    let dispatch_ident = format_ident!("{}_slop_dispatch", fn_ident);
    let receiver_arg = receiver.map(|recv| quote!(#recv,));
    let dispatch_fn = quote! {
        #[doc = concat!("JSON dispatch for `", #exposed_name, "`, generated by `#[slop::function]`.")]
        #vis fn #dispatch_ident(
            #receiver_arg
            params: &::slop_sdk::Json,
        ) -> ::std::result::Result<::slop_sdk::Json, ::std::string::String> {
            #(#extractions)*
            #body
        }
    };

    Ok(quote! {
        #item
        #def_const
        #dispatch_fn
    })
}
